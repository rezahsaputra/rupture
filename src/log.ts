import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const LINE_CAP = 2000;
const FILE_CAP = 5 * 1024 * 1024;
const REDACT = /key|token|secret|password|authorization|cookie/i;

type State = { dir: string; path: string; made: boolean; dead: boolean };

function stringify(data: unknown): string {
	const seen = new WeakSet<object>();
	try {
		const out = JSON.stringify(data, (key, value) => {
			if (key && REDACT.test(key)) return "[redacted]";
			if (typeof value === "object" && value !== null) {
				if (seen.has(value)) return "[circular]";
				seen.add(value);
			}
			return value;
		});
		return out ?? String(data);
	} catch {
		return "[unserializable]";
	}
}

export class Log {
	private st: State | undefined;
	private scope = "";

	constructor(dir: string, session: string, enabled: boolean) {
		if (enabled)
			this.st = {
				dir,
				path: join(dir, `${session}.log`),
				made: false,
				dead: false,
			};
	}

	get path(): string | undefined {
		return this.st?.path;
	}

	child(scope: string): Log {
		const c = new Log("", "", false);
		c.st = this.st;
		c.scope = this.scope ? `${this.scope}/${scope}` : scope;
		return c;
	}

	debug(msg: string, data?: unknown): void {
		this.write("DEBUG", msg, data);
	}

	info(msg: string, data?: unknown): void {
		this.write("INFO", msg, data);
	}

	warn(msg: string, data?: unknown): void {
		this.write("WARN", msg, data);
	}

	error(msg: string, data?: unknown): void {
		this.write("ERROR", msg, data);
	}

	private write(level: string, msg: string, data?: unknown): void {
		const st = this.st;
		if (!st || st.dead) return;
		let line = `${new Date().toISOString()} ${level}`;
		if (this.scope) line += ` [${this.scope}]`;
		line += ` ${msg}`;
		if (data !== undefined) line += ` ${stringify(data)}`;
		if (line.length > LINE_CAP) line = `${line.slice(0, LINE_CAP - 1)}…`;
		try {
			if (!st.made) {
				mkdirSync(st.dir, { recursive: true });
				st.made = true;
			}
			let size = 0;
			try {
				size = statSync(st.path).size;
			} catch {
				size = 0;
			}
			if (size > FILE_CAP) {
				rmSync(`${st.path}.1`, { force: true });
				renameSync(st.path, `${st.path}.1`);
			}
			appendFileSync(st.path, `${line}\n`);
		} catch {
			st.dead = true;
		}
	}
}
