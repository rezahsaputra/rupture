import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { join } from "node:path";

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
export class Core {
	private child = spawn(
		process.env.RUPTURE_CORE || join(import.meta.dir, "../bin/rupture-core"),
		[],
		{ stdio: ["pipe", "pipe", "inherit"], env: { PATH: process.env.PATH } },
	);
	private seq = 0;
	private failure?: Error;
	private pending = new Map<
		number,
		{ resolve: (v: string) => void; reject: (e: Error) => void }
	>();
	constructor(
		private session: string,
		private role: Role,
		private agent: string = role,
	) {
		const fail = (e: Error) => {
			this.failure = e;
			for (const { reject } of this.pending.values()) reject(e);
			this.pending.clear();
		};
		this.child.on("error", fail);
		this.child.stdin.on("error", fail);
		this.child.on("close", (code) =>
			fail(new Error("Blood core stopped (" + code + ")")),
		);
		createInterface({ input: this.child.stdout }).on("line", (line) => {
			try {
				const r = JSON.parse(line);
				const p = this.pending.get(r.id);
				if (
					!p ||
					r.v !== 1 ||
					r.session !== session ||
					r.agent !== agent ||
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
	}
	send(event: string, fields: Fields = {}): Promise<string> {
		if (this.failure) return Promise.reject(this.failure);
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
	close() {
		this.child.stdin.end();
		this.child.kill();
	}
}
