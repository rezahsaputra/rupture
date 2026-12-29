import { chmodSync } from "node:fs";
import { Account, accountDir } from "./account";
import { Provider } from "./provider";
import { socketPath, type PlanRequest, type PlanResult } from "./subscription";

async function discover(token: string) {
	const res = await fetch("https://api.openai.com/v1/models", {
		headers: { Authorization: "Bearer " + token },
		redirect: "error",
		signal: AbortSignal.timeout(15000),
	});
	if (!res.ok) throw Error("Could not list models");
	const data = (await res.json()) as {
		models?: { visibility: string; slug: string }[];
	};
	return (
		data.models
			?.filter((m) => m.visibility === "list" && typeof m.slug === "string")
			.map((m) => m.slug) ?? []
	);
}

type Inference = (
	request: PlanRequest,
	key: string,
	signal: AbortSignal,
	delta: (text: string) => void,
) => Promise<PlanResult>;
export function serveAccount(
	account: Account,
	socket: string,
	infer: Inference,
	list = discover,
) {
	let cached: { token: string; models: string[] } | undefined;
	async function available(token: string) {
		if (cached?.token === token) return cached.models;
		const models = await list(token);
		cached = { token, models };
		return models;
	}
	const server = Bun.serve({
		unix: socket,
		idleTimeout: 0,
		maxRequestBodySize: 24 * 1024 * 1024,
		async fetch(req) {
			const path = new URL(req.url).pathname;
			const state = account.status();
			if (path === "/status" || path === "/models") {
				if (state === "signed-out") cached = undefined;
				if (path === "/models" && state !== "signed-out") {
					try {
						return Response.json({
							state: "connected",
							models: await available(await account.access()),
						});
					} catch {
						return Response.json({ state: "unavailable", models: [] });
					}
				}
				return Response.json({ state, label: account.label(), models: [] });
			}
			if (path !== "/stream" || req.method !== "POST")
				return new Response(null, { status: 404 });
			if (state === "signed-out") return new Response(null, { status: 401 });
			const input = (await req.json()) as PlanRequest;
			if (
				!input ||
				typeof input.id !== "string" ||
				typeof input.system !== "string" ||
				!Array.isArray(input.messages) ||
				!Array.isArray(input.tools)
			)
				return new Response(null, { status: 400 });
			const abort = new AbortController();
			const signal = AbortSignal.any([
				abort.signal,
				req.signal,
				AbortSignal.timeout(5 * 60 * 1000),
			]);
			const body = new ReadableStream<Uint8Array>({
				async start(controller) {
					const emit = (event: unknown) => {
						if (!abort.signal.aborted)
							controller.enqueue(Buffer.from(JSON.stringify(event) + "\n"));
					};
					let error = "Check ChatGPT plan access with rupture login.";
					try {
						const token = await account.access();
						const models = await available(token);
						const id = input.id === "auto" ? models[0] : input.id;
						if (!id || !models.includes(id)) {
							emit({
								error:
									"Model unavailable for this ChatGPT plan. Use /model chatgpt/auto.",
							});
							return;
						}
						error =
							"ChatGPT request failed. Check your plan limits or sign in again with rupture login.";
						const result = await infer(
							{ ...input, id },
							token,
							signal,
							(text) => emit({ delta: text }),
						);
						emit({ result: { ...result, cost: 0 } });
					} catch {
						emit({ error });
					} finally {
						if (!abort.signal.aborted) controller.close();
					}
				},
				cancel() {
					abort.abort();
				},
			});
			return new Response(body, {
				headers: {
					"content-type": "application/x-ndjson",
					"cache-control": "no-store",
				},
			});
		},
		error() {
			return new Response(null, { status: 503 });
		},
	});
	chmodSync(socket, 0o600);
	return server;
}
if (import.meta.main) {
	const provider = new Provider();
	serveAccount(new Account(accountDir), socketPath, (r, key, signal, delta) =>
		provider.chatGPT(r, key, signal, delta),
	);
}
