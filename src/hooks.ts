import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type HookEvent = "preTool" | "postTool" | "turnEnd";
export type HookDef = { match?: string; command: string };
export type HookResult = {
	command: string;
	ok: boolean;
	output: string;
	block: boolean;
};

type Payload = { action?: string; detail?: string };

const EVENTS: readonly HookEvent[] = ["preTool", "postTool", "turnEnd"];
const MAX_OUTPUT = 10 * 1024;
const TIMEOUT = 10_000;

// Same glob semantics as src/permissions.ts: * spans any run (incl. empty),
// ? one char, anchored, case-sensitive.
function glob(pattern: string): RegExp {
	const source = pattern.replace(/[.*+?^${}()|[\]\\]/g, (char) =>
		char === "*" ? "[^]*" : char === "?" ? "[^]" : `\\${char}`,
	);
	return new RegExp(`^${source}$`);
}

// Same secret scrub src/tools.ts applies to bash children.
function scrubbedEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env))
		if (
			!/(?:secret|token|api[_-]?key|credential|password|auth)/i.test(key) &&
			value !== undefined
		)
			env[key] = value;
	return env;
}

export class Hooks {
	private readonly root: string;
	private readonly hooks: Record<HookEvent, HookDef[]> = {
		preTool: [],
		postTool: [],
		turnEnd: [],
	};

	constructor(root: string, home: string) {
		this.root = root;
		// Global first, then project: that is the execution order.
		for (const file of [
			join(home, "settings.json"),
			join(root, ".rupture", "settings.json"),
		])
			this.load(file);
	}

	has(event: HookEvent): boolean {
		return this.hooks[event].length > 0;
	}

	async run(event: HookEvent, payload: Payload): Promise<HookResult[]> {
		const action = payload.action ?? "";
		const results: HookResult[] = [];
		for (const def of this.hooks[event])
			if (def.match === undefined || glob(def.match).test(action))
				results.push(await this.exec(def.command, event, payload));
		return results;
	}

	private load(file: string): void {
		try {
			const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
			const hooks: unknown = (raw as Record<string, unknown>).hooks;
			if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks))
				return;
			for (const event of EVENTS) {
				const defs: unknown = (hooks as Record<string, unknown>)[event];
				if (!Array.isArray(defs)) continue;
				for (const def of defs) {
					if (typeof def !== "object" || def === null || Array.isArray(def))
						continue;
					const { match, command } = def as Record<string, unknown>;
					if (typeof command !== "string" || command === "") continue;
					if (match !== undefined && typeof match !== "string") continue;
					this.hooks[event].push(
						match === undefined ? { command } : { match, command },
					);
				}
			}
		} catch {
			// Missing or malformed settings file: no hooks from it.
		}
	}

	private exec(
		command: string,
		event: HookEvent,
		payload: Payload,
	): Promise<HookResult> {
		return new Promise((resolve) => {
			const win = process.platform === "win32";
			const env = scrubbedEnv();
			env.RUPTURE_HOOK_EVENT = event;
			env.RUPTURE_HOOK_ACTION = payload.action ?? "";
			let child: ReturnType<typeof spawn>;
			try {
				child = spawn(win ? "cmd" : "sh", [win ? "/c" : "-c", command], {
					cwd: this.root,
					env,
					windowsHide: true,
					windowsVerbatimArguments: win,
					detached: !win,
					stdio: ["pipe", "pipe", "pipe"],
				});
			} catch (error) {
				resolve({ command, ok: false, output: String(error), block: false });
				return;
			}
			let out = "";
			let bytes = 0;
			let done = false;
			const finish = (ok: boolean, output: string, code: number | null) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve({
					command,
					ok,
					output,
					block: event === "preTool" && code === 2,
				});
			};
			const kill = () => {
				try {
					if (win && child.pid)
						spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
							windowsHide: true,
							stdio: "ignore",
						});
					else if (child.pid) process.kill(-child.pid, "SIGKILL");
					else child.kill();
				} catch {
					child.kill();
				}
			};
			const timer = setTimeout(() => {
				kill();
				for (const stream of [child.stdin, child.stdout, child.stderr])
					stream?.destroy();
				finish(
					false,
					`${out}${out && !out.endsWith("\n") ? "\n" : ""}[hook timed out after ${TIMEOUT / 1000}s]`,
					null,
				);
			}, TIMEOUT);
			const collect = (chunk: Buffer) => {
				if (bytes >= MAX_OUTPUT) return;
				bytes += chunk.length;
				out += chunk.toString();
				if (bytes > MAX_OUTPUT)
					out = Buffer.from(out).subarray(0, MAX_OUTPUT).toString();
			};
			child.stdout?.on("data", collect);
			child.stderr?.on("data", collect);
			child.on("error", (error) => finish(false, out || String(error), null));
			child.on("close", (code) => finish(code === 0, out, code));
			child.stdin?.on("error", () => {});
			child.stdin?.end(JSON.stringify(payload));
		});
	}
}
