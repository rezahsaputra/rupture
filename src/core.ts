import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { Log } from "./log";

export type Role = "main" | "worker" | "reviewer" | "explorer";
type Fields = {
	text?: string;
	name?: string;
	count?: number;
	limit?: number;
	snapshot?: string;
	start?: number;
	end?: number;
	hash?: string;
	endHash?: string;
	content?: string;
};
const boot = () =>
	spawn(
		process.env.RUPTURE_CORE || join(import.meta.dir, "../bin/rupture-core"),
		[],
		{ stdio: ["pipe", "pipe", "inherit"], env: { PATH: process.env.PATH } },
	);
export class Core {
	private child: ReturnType<typeof boot>;
	private seq = 0;
	private failure?: Error;
	private closed = false;
	private restarts = 0;
	private restoring?: Promise<void>;
	private ledger: { event: string; text: string }[] = [];
	private pending = new Map<
		number,
		{ resolve: (v: string) => void; reject: (e: Error) => void }
	>();
	constructor(
		private session: string,
		private role: Role,
		private agent: string = role,
		private log?: Log,
	) {
		this.child = this.start();
	}
	private start() {
		const child = boot();
		this.log?.debug("core spawn", { role: this.role, agent: this.agent });
		const stale = () => child !== this.child;
		const fail = (e: Error) => {
			if (stale()) return;
			this.failure = e;
			for (const { reject } of this.pending.values()) reject(e);
			this.pending.clear();
		};
		child.on("error", fail);
		child.stdin.on("error", fail);
		child.on("close", () => {
			if (stale() || this.closed) return;
			fail(new Error("Blood core crashed — turn aborted"));
			this.log?.error("core crashed", { restarts: this.restarts });
			if (this.restarts++ >= 2) return;
			this.failure = undefined;
			this.log?.info("core restart", { attempt: this.restarts });
			const next = this.start();
			this.child = next;
			const gate: Promise<void> = this.replay()
				.then(() => {
					this.log?.debug("core replayed", { events: this.ledger.length });
				})
				.catch((e) => {
					if (this.child === next)
						this.failure = e instanceof Error ? e : new Error(String(e));
				})
				.finally(() => {
					if (this.restoring === gate) this.restoring = undefined;
				});
			this.restoring = gate;
		});
		createInterface({ input: child.stdout }).on("line", (line) => {
			if (stale()) return;
			try {
				const r = JSON.parse(line);
				const p = this.pending.get(r.id);
				if (
					!p ||
					r.v !== 1 ||
					r.session !== this.session ||
					r.agent !== this.agent ||
					typeof r.text !== "string"
				)
					throw new Error("Invalid Blood response");
				this.pending.delete(r.id);
				if (r.event === "error") p.reject(new Error(r.text));
				else p.resolve(r.text);
			} catch (e) {
				fail(e as Error);
				this.close();
			}
		});
		return child;
	}
	private post(event: string, fields: Fields): Promise<string> {
		const id = ++this.seq;
		const {
			name = "",
			text = "",
			count = 0,
			limit = 0,
			snapshot = "",
			start = 0,
			end = 0,
			hash = "",
			endHash = "",
			content = "",
		} = fields;
		if (
			![name, text, snapshot, hash, endHash, content].every(
				(x) => typeof x === "string",
			) ||
			![count, limit, start, end].every(
				(x) => Number.isSafeInteger(x) && x >= 0,
			)
		)
			return Promise.reject(new Error("Invalid Blood request fields"));
		const data = JSON.stringify({
			v: 1,
			id,
			session: this.session,
			agent: this.agent,
			role: this.role,
			event,
			name,
			text,
			count,
			limit,
			snapshot,
			start,
			end,
			hash,
			endHash,
			content,
		});
		if (Buffer.byteLength(data) > 16 * 1024 * 1024)
			return Promise.reject(new Error("Core request exceeds 16 MiB"));
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.child.stdin.write(data + "\n");
		});
	}
	// Context-bearing events are kept so a crashed core can be restarted with
	// its conversation replayed. Turn position, budget accrual, round counts
	// and subagent slots live only in the Blood core and are not recovered.
	private async replay() {
		for (const e of this.ledger) await this.post(e.event, { text: e.text });
	}
	async send(event: string, fields: Fields = {}): Promise<string> {
		while (this.restoring) await this.restoring;
		if (this.failure) throw this.failure;
		const text = await this.post(event, fields);
		if (event === "compact") this.ledger = [{ event, text: fields.text ?? "" }];
		else if (["user", "assistant", "result", "restore"].includes(event))
			this.ledger.push({ event: "restore", text: fields.text ?? "" });
		return text;
	}
	close() {
		this.closed = true;
		this.log?.debug("core exit", { role: this.role, agent: this.agent });
		const stopped = new Error("Blood core stopped");
		for (const { reject } of this.pending.values()) reject(stopped);
		this.pending.clear();
		this.child.stdin.end();
		this.child.kill();
	}
}
