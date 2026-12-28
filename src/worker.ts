import { createServer, type Socket } from "node:net";
import { chmod, lstat, realpath, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Core } from "./core";
import { fileTools, Tools } from "./tools";

const SOCKET_NAME = ".rupture-worker.sock";
const MAX_FRAME = 16 * 1024 * 1024;
const OPERATION_TIMEOUT = 60_000;
const allowedTools = new Set(fileTools.map((tool) => tool.name));

type WorkerRequest =
	| { type: "run"; id: string; name: string; args: Record<string, any> }
	| { type: "cancel"; id: string };
type CoreLike = Pick<Core, "send" | "close">;

export type WorkerHandle = { socketPath: string; close(): Promise<void> };

/** Start the per-slot Unix socket server. `tools` is injectable for local protocol tests. */
export async function startWorker(
	slotDir: string,
	tools?: Tools,
): Promise<WorkerHandle> {
	if (process.platform === "win32")
		throw new Error("Worker sockets require a Unix host");
	const slot = await realpath(resolve(slotDir));
	const socketPath = join(slot, SOCKET_NAME);
	const core: CoreLike | undefined = tools
		? undefined
		: new Core("sandbox", "worker");
	let runnerPromise: Promise<Tools> | undefined;
	const getRunner = async (): Promise<Tools> => {
		if (tools) return tools;
		runnerPromise ??= (async () => {
			const expected = join(slot, "work");
			const work = await realpath(expected);
			if (work !== expected)
				throw new Error("Worker workspace escaped its slot");
			return new Tools(
				work,
				(op, text, args) => core!.send(op, { ...args, text }),
				async () => true,
				async () => {},
			);
		})();
		try {
			return await runnerPromise;
		} catch (error) {
			runnerPromise = undefined;
			throw error;
		}
	};

	try {
		const existing = await lstat(socketPath);
		if (!existing.isSocket())
			throw new Error("Worker socket path is occupied by a non-socket file");
		await unlink(socketPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			core?.close();
			throw error;
		}
	}

	const running = new Map<string, AbortController>();
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.setNoDelay(true);
		let input = "";
		const decoder = new StringDecoder("utf8");
		const respond = (value: unknown) => {
			const line = `${JSON.stringify(value)}\n`;
			if (Buffer.byteLength(line) <= MAX_FRAME && !socket.destroyed)
				socket.write(line);
		};
		socket.on("data", (chunk) => {
			input += decoder.write(chunk);
			if (Buffer.byteLength(input) > MAX_FRAME) {
				socket.destroy(new Error("Request too large"));
				return;
			}
			while (true) {
				const newline = input.indexOf("\n");
				if (newline < 0) break;
				const line = input.slice(0, newline);
				input = input.slice(newline + 1);
				let request: WorkerRequest;
				try {
					request = JSON.parse(line) as WorkerRequest;
				} catch {
					respond({ id: "", ok: false, error: "Invalid worker request" });
					continue;
				}
				if (request.type === "cancel") {
					if (typeof request.id === "string") running.get(request.id)?.abort();
					continue;
				}
				if (
					request.type !== "run" ||
					typeof request.id !== "string" ||
					!request.id ||
					typeof request.name !== "string" ||
					!request.args ||
					typeof request.args !== "object" ||
					Array.isArray(request.args)
				) {
					respond({
						id: typeof request.id === "string" ? request.id : "",
						ok: false,
						error: "Invalid worker request",
					});
					continue;
				}
				if (!allowedTools.has(request.name)) {
					respond({
						id: request.id,
						ok: false,
						error: "Tool is not available in the worker",
					});
					continue;
				}
				if (running.has(request.id)) {
					respond({ id: request.id, ok: false, error: "Duplicate request id" });
					continue;
				}
				const controller = new AbortController();
				running.set(request.id, controller);
				const timer = setTimeout(() => controller.abort(), OPERATION_TIMEOUT);
				void getRunner()
					.then((runner) =>
						runner.run(request.name, request.args, controller.signal),
					)
					.then(
						(text) => respond({ id: request.id, ok: true, text }),
						(error: unknown) =>
							respond({
								id: request.id,
								ok: false,
								error:
									error instanceof Error
										? error.message
										: "Worker operation failed",
							}),
					)
					.finally(() => {
						clearTimeout(timer);
						running.delete(request.id);
					});
			}
		});
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => sockets.delete(socket));
	});

	try {
		await new Promise<void>((resolveListen, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => {
				server.removeListener("error", reject);
				resolveListen();
			});
		});
		await chmod(socketPath, 0o600);
	} catch (error) {
		await new Promise<void>((resolveClose) =>
			server.close(() => resolveClose()),
		);
		core?.close();
		try {
			await unlink(socketPath);
		} catch {}
		throw error;
	}

	return {
		socketPath,
		close: async () => {
			for (const controller of running.values()) controller.abort();
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolveClose) =>
				server.close(() => resolveClose()),
			);
			core?.close();
			try {
				const info = await lstat(socketPath);
				if (info.isSocket()) await unlink(socketPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		},
	};
}

if (import.meta.main) {
	const slot = process.env.SLOT_DIR;
	if (!slot) throw new Error("SLOT_DIR is required");
	const worker = await startWorker(slot);
	const shutdown = () => {
		void worker.close().finally(() => process.exit(0));
	};
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
}
