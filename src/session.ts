import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

const SESSION_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_INSTRUCTIONS = 48_000;
const EMPTY_PRUNE_MS = 86_400_000;
const TITLE_LENGTH = 60;
const TURN_LENGTH = 80;
const tokenPatterns: RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}\b/gi,
	/\b(?:sk-(?:live|test|proj)-|sk_live_|sk_test_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA)[A-Za-z0-9_./+=-]{8,}\b/g,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
	/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\s*[:=]\s*["']?([A-Za-z0-9_./+=-]{8,})["']?/gi,
];
const sensitiveKey =
	/(?:secret|token|api[_-]?key|credential|password|private[_-]?key|authorization)/i;

function safeRead(file: string): string | undefined {
	try {
		const stat = lstatSync(file);
		if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

function redactText(value: string, knownSecrets: string[]): string {
	let result = value;
	for (const secret of knownSecrets)
		result = result.split(secret).join("[REDACTED]");
	for (const pattern of tokenPatterns) {
		pattern.lastIndex = 0;
		result = result.replace(pattern, (match) => {
			const eq = match.search(/[:=]/);
			if (
				eq >= 0 &&
				/(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)/i.test(
					match.slice(0, eq),
				)
			)
				return `${match.slice(0, eq + 1)}[REDACTED]`;
			return "[REDACTED]";
		});
	}
	return result;
}

function redact(value: unknown, knownSecrets: string[]): unknown {
	if (typeof value === "string") return redactText(value, knownSecrets);
	if (Array.isArray(value))
		return value.map((entry) => redact(entry, knownSecrets));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			out[key] =
				sensitiveKey.test(key) && typeof entry === "string"
					? "[REDACTED]"
					: redact(entry, knownSecrets);
		}
		return out;
	}
	return value;
}

function environmentSecrets(): string[] {
	return Object.entries(process.env)
		.filter(
			([key, value]) =>
				sensitiveKey.test(key) &&
				typeof value === "string" &&
				value.length >= 4,
		)
		.map(([, value]) => value as string)
		.sort((a, b) => b.length - a.length);
}

/** The text of a user-message event in either stored shape — top-level
 * `{role:"user",text}` or `{type:"user",message:{role:"user",text}}`. */
function userText(event: any): string | undefined {
	for (const message of [event, event?.message]) {
		if (
			message &&
			typeof message === "object" &&
			message.role === "user" &&
			typeof message.text === "string"
		)
			return message.text;
	}
	return undefined;
}

function firstLine(text: string, max: number): string {
	return (text.split(/\r?\n/, 1)[0] ?? "").trim().slice(0, max).trim();
}

function firstUserLine(raw: string): string | undefined {
	for (const line of raw.split("\n")) {
		if (!line) continue;
		let event: any;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		const text = userText(event);
		if (text === undefined) continue;
		return firstLine(text, TITLE_LENGTH) || "(untitled)";
	}
	return undefined;
}

export class Sessions {
	private readonly dir: string;
	private readonly exportsDir: string;
	private readonly tails = new Map<string, { size: number; mtimeMs: number }>();
	constructor(home: string, workspaceId: string) {
		const homePath = path.resolve(home);
		const workspaceHash = createHash("sha256")
			.update(workspaceId)
			.digest("hex");
		this.dir = path.join(homePath, "sessions", workspaceHash);
		this.exportsDir = path.join(homePath, "exports");
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		mkdirSync(this.exportsDir, { recursive: true, mode: 0o700 });
	}

	create(): string {
		const id = randomUUID();
		writeFileSync(this.sessionPath(id), "", { flag: "wx", mode: 0o600 });
		this.touch(id);
		return id;
	}

	private touch(id: string) {
		writeFileSync(path.join(this.dir, ".latest"), id, { mode: 0o600 });
	}

	/** Resumable session ids, most recently modified first. Sessions without a
	 * user message (such as the file every launch creates) are excluded. */
	list(): string[] {
		return this.entries().map(({ id }) => id);
	}

	/** Resumable sessions with a derived title: the first user message's first
	 * line. Same filtering and order as list(). Stale user-less sessions older
	 * than a day are pruned in passing. */
	entries(): { id: string; title: string; updated: number }[] {
		const latest = safeRead(path.join(this.dir, ".latest"));
		const cutoff = Date.now() - EMPTY_PRUNE_MS;
		const rows: { id: string; title: string; updated: number }[] = [];
		for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
			if (
				!entry.isFile() ||
				entry.isSymbolicLink() ||
				!SESSION_ID.test(entry.name)
			)
				continue;
			const file = path.join(this.dir, entry.name);
			const raw = safeRead(file);
			let updated: number;
			try {
				updated = statSync(file).mtimeMs;
			} catch {
				continue;
			}
			const title = raw === undefined ? undefined : firstUserLine(raw);
			if (title === undefined) {
				if (raw !== undefined && updated < cutoff) {
					rmSync(file, { force: true });
					this.tails.delete(entry.name);
				}
				continue;
			}
			rows.push({ id: entry.name, title, updated });
		}
		return rows.sort(
			(a, b) =>
				b.updated - a.updated ||
				Number(b.id === latest) - Number(a.id === latest) ||
				b.id.localeCompare(a.id),
		);
	}

	append(id: string, event: Record<string, unknown>): void {
		const file = this.sessionPath(id);
		if (!event || typeof event !== "object" || Array.isArray(event))
			throw new Error("Session event must be an object");
		const redacted = redact(event, environmentSecrets());
		const line = JSON.stringify(redacted);
		if (typeof line !== "string")
			throw new Error("Session event is not serializable");
		const tail = this.tails.get(id);
		const before = statSync(file);
		if (tail && tail.size === before.size && tail.mtimeMs === before.mtimeMs) {
			// The file is exactly as our last append left it: a clean "\n" tail.
			appendFileSync(file, `${line}\n`, { mode: 0o600 });
		} else {
			// First open, or changed behind our back: verify and repair the tail.
			const raw = readFileSync(file, "utf8");
			const records = raw.split("\n");
			if (raw.endsWith("\n")) records.pop();
			const nonempty = records.filter((record) => record.length > 0);
			let repairAt: number | undefined;
			for (let i = 0; i < nonempty.length; i++) {
				try {
					JSON.parse(nonempty[i]!);
				} catch (error) {
					if (raw.endsWith("\n") || i !== nonempty.length - 1)
						throw new Error("Corrupt session record before final tail", {
							cause: error,
						});
					const bad = nonempty[i]!;
					const offset = raw.lastIndexOf(bad);
					repairAt = offset < 0 ? 0 : offset;
				}
			}
			if (repairAt !== undefined)
				writeFileSync(file, raw.slice(0, repairAt), { flag: "w", mode: 0o600 });
			const current = repairAt === undefined ? raw : raw.slice(0, repairAt);
			const needsSeparator = current.length > 0 && !current.endsWith("\n");
			appendFileSync(file, `${needsSeparator ? "\n" : ""}${line}\n`, {
				mode: 0o600,
			});
		}
		const after = statSync(file);
		this.tails.set(id, { size: after.size, mtimeMs: after.mtimeMs });
		this.touch(id);
	}

	load(id: string): any[] {
		const raw = readFileSync(this.sessionPath(id), "utf8");
		const lines = raw.split("\n");
		const hasInterruptedTail = !raw.endsWith("\n");
		const events: any[] = [];
		let tail: string | undefined;
		if (hasInterruptedTail) {
			tail = lines.pop();
		}
		for (const line of lines) {
			if (!line) continue;
			try {
				events.push(JSON.parse(line));
			} catch (error) {
				throw new Error("Corrupt session record before interrupted tail", {
					cause: error,
				});
			}
		}
		if (tail) {
			try {
				events.push(JSON.parse(tail));
			} catch {
				/* A malformed unterminated final record is an interrupted append. */
			}
		}
		return events;
	}

	branch(id: string): string {
		return this.fork(id);
	}

	/** The session's user messages in order: `turn` is the 1-based ordinal
	 * among user messages, `text` the message's first line trimmed to 80
	 * chars. Both stored user-event shapes count. Non-existent or unreadable
	 * sessions yield []. */
	userTurns(id: string): { turn: number; text: string }[] {
		let events: any[];
		try {
			events = this.load(id);
		} catch {
			return [];
		}
		const turns: { turn: number; text: string }[] = [];
		for (const event of events) {
			const text = userText(event);
			if (text === undefined) continue;
			turns.push({ turn: turns.length + 1, text: firstLine(text, TURN_LENGTH) });
		}
		return turns;
	}

	/** Copy a session into a fresh one, cut after turn `uptoTurn`'s full
	 * exchange: events up to but not including the (uptoTurn+1)-th user
	 * message (to EOF when it was the last turn), so a resumed fork never
	 * lands on an unanswered prompt. No `uptoTurn` copies the whole
	 * conversation. Returns the new session id. */
	fork(id: string, uptoTurn?: number): string {
		const events = this.load(id);
		let kept = events;
		if (uptoTurn !== undefined) {
			if (!Number.isInteger(uptoTurn) || uptoTurn < 1)
				throw new Error(`Invalid turn: ${uptoTurn}`);
			let seen = 0;
			let cut = events.length;
			for (let i = 0; i < events.length; i++) {
				if (userText(events[i]) === undefined) continue;
				if (++seen === uptoTurn + 1) {
					cut = i;
					break;
				}
			}
			if (seen < uptoTurn)
				throw new Error(
					`Invalid turn: ${uptoTurn} (session has ${seen} user turns)`,
				);
			kept = events.slice(0, cut);
		}
		const forkId = this.create();
		const content = kept.map((event) => JSON.stringify(event)).join("\n");
		if (content)
			writeFileSync(this.sessionPath(forkId), `${content}\n`, {
				mode: 0o600,
			});
		return forkId;
	}

	exportTo(id: string): string {
		const target = path.join(this.exportsDir, `${id}.json`);
		writeFileSync(target, `${JSON.stringify(this.load(id), null, 2)}\n`, {
			flag: "w",
			mode: 0o600,
		});
		return target;
	}

	private sessionPath(id: string): string {
		if (!SESSION_ID.test(id)) throw new Error("Invalid session id");
		const file = path.join(this.dir, id);
		try {
			const stat = lstatSync(file);
			if (!stat.isFile() || stat.isSymbolicLink())
				throw new Error("Invalid session file");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			if (id && existsSync(file)) throw new Error("Invalid session file");
		}
		return file;
	}
}

export function instructions(root: string): string {
	const rootPath = path.resolve(root);
	const chunks: string[] = [];
	const agentFile = path.join(rootPath, "AGENTS.md");
	const agents = safeRead(agentFile);
	if (agents) chunks.push(`## AGENTS.md\n${agents.slice(0, 24_000)}`);

	const agentsDir = path.join(rootPath, ".agents");
	try {
		const parentStat = lstatSync(agentsDir);
		if (!parentStat.isDirectory() || parentStat.isSymbolicLink())
			return chunks.join("\n\n").slice(0, MAX_INSTRUCTIONS);
	} catch {
		return chunks.join("\n\n").slice(0, MAX_INSTRUCTIONS);
	}
	const skillsDir = path.join(agentsDir, "skills");
	try {
		if (!lstatSync(skillsDir).isDirectory())
			return chunks.join("\n\n").slice(0, MAX_INSTRUCTIONS);
	} catch {
		return chunks.join("\n\n").slice(0, MAX_INSTRUCTIONS);
	}
	const skills: string[] = [];
	for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		const skillFile = path.join(skillsDir, entry.name, "SKILL.md");
		const body = safeRead(skillFile);
		if (!body) continue;
		let description = "";
		const frontMatter = body.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
		const fromFront = frontMatter?.[1]
			?.match(/^description:\s*(.+)$/m)?.[1]
			?.trim();
		if (fromFront) description = fromFront.replace(/^['"]|['"]$/g, "");
		else
			description =
				body
					.split(/\r?\n/)
					.map((line) => line.trim())
					.find((line) => line && !line.startsWith("#") && line !== "---") ??
				"";
		skills.push(`- ${entry.name}${description ? `: ${description}` : ""}`);
	}
	if (skills.length)
		chunks.push(`## Available skills\n${skills.sort().join("\n")}`);
	return chunks.join("\n\n").slice(0, MAX_INSTRUCTIONS);
}
