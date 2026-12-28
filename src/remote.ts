import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

const SOCKET_NAME = ".rupture-worker.sock";
const MAX_FRAME = 16 * 1024 * 1024;
const CONNECT_TIMEOUT = 5_000;
const REQUEST_TIMEOUT = 65_000;

type Reply =
	| { id: string; ok: true; text: string }
	| { id: string; ok: false; error: string };

export async function remote(
	slot: string,
	name: string,
	args: Record<string, any>,
	signal: AbortSignal,
): Promise<string> {
	if (signal.aborted) throw new Error("Operation cancelled");
	if (
		!name ||
		typeof name !== "string" ||
		!args ||
		typeof args !== "object" ||
		Array.isArray(args)
	)
		throw new Error("Invalid worker request");
	if (process.platform === "win32")
		throw new Error("Worker sockets require a Unix host");
	const socketPath = join(resolve(slot), SOCKET_NAME);
	const id = randomUUID();
	const request = JSON.stringify({ type: "run", id, name, args });
	if (Buffer.byteLength(request) > MAX_FRAME)
		throw new Error("Worker request exceeds the size limit");

	return await new Promise<string>((resolveReply, reject) => {
		let socket: Socket | undefined;
		let done = false;
		let buffer = "";
		const decoder = new StringDecoder("utf8");
		let connectTimer: ReturnType<typeof setTimeout>;
		let requestTimer: ReturnType<typeof setTimeout>;
		const finish = (error?: Error, value?: string) => {
			if (done) return;
			done = true;
			clearTimeout(connectTimer);
			clearTimeout(requestTimer);
			signal.removeEventListener("abort", onAbort);
			socket?.destroy();
			if (error) reject(error);
			else resolveReply(value ?? "");
		};
		const cancel = (reason = "Operation cancelled") => {
			const current = socket;
			if (!current || current.destroyed || !current.writable)
				return finish(new Error(reason));
			const fallback = setTimeout(() => finish(new Error(reason)), 100);
			current.write(`${JSON.stringify({ type: "cancel", id })}\n`, () => {
				clearTimeout(fallback);
				finish(new Error(reason));
			});
		};
		const onAbort = () => cancel();
		signal.addEventListener("abort", onAbort, { once: true });
		connectTimer = setTimeout(
			() => finish(new Error("Worker connection timed out")),
			CONNECT_TIMEOUT,
		);
		socket = createConnection(socketPath);
		socket.once("connect", () => {
			clearTimeout(connectTimer);
			if (signal.aborted) return cancel();
			requestTimer = setTimeout(() => {
				cancel("Worker request timed out");
			}, REQUEST_TIMEOUT);
			socket?.write(`${request}\n`);
		});
		socket.on("data", (chunk) => {
			buffer += decoder.write(chunk);
			if (Buffer.byteLength(buffer) > MAX_FRAME)
				return finish(new Error("Worker response exceeds the size limit"));
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			let reply: Reply;
			try {
				reply = JSON.parse(buffer.slice(0, end)) as Reply;
			} catch {
				return finish(new Error("Worker returned an invalid response"));
			}
			if (!reply || reply.id !== id || typeof reply.ok !== "boolean")
				return finish(new Error("Worker returned a mismatched response"));
			if (reply.ok && typeof reply.text === "string")
				finish(undefined, reply.text);
			else if (!reply.ok && typeof reply.error === "string")
				finish(new Error(reply.error));
			else finish(new Error("Worker returned an invalid response"));
		});
		socket.once("error", (error) =>
			finish(new Error(`Worker connection failed: ${error.message}`)),
		);
		socket.once("close", () => {
			if (!done) finish(new Error("Worker connection closed before replying"));
		});
	});
}
