import { planStream, type PlanRequest } from "./subscription";
import type {
	Api,
	AssistantMessage,
	Message as PiMessage,
	Model as PiModel,
	Tool as PiTool,
} from "@earendil-works/pi-ai";
import { streamSimple as streamPiSimple } from "@earendil-works/pi-ai/compat";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

export type Tool = {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
};
export type Call = { id: string; name: string; args: Record<string, unknown> };
export type Msg = {
	role: "user" | "assistant" | "tool";
	text: string;
	calls?: Call[];
	id?: string;
	name?: string;
	raw?: unknown;
};

export type StreamResult = {
	message: Msg;
	tokens: number;
	cost: number;
	stopReason?: string;
};
export type RetryOptions = { attempts?: number; baseDelayMs?: number };

const modelCatalog = builtinModels();
const DEFAULT_MODELS = ["openai/gpt-5.4-mini", "anthropic/claude-haiku-4-5"];
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 529]);
const RETRY_AFTER_CAP_MS = 30_000;
const NETWORK_PATTERN =
	/econnreset|econnrefused|epipe|etimedout|enotfound|socket|network|fetch failed|connection|terminated/i;

class TransientError extends Error {
	constructor(
		message: string,
		readonly status?: number,
		readonly retryAfterMs?: number,
	) {
		super(message);
	}
}

function sanitize(text: string, secret?: string): string {
	let out = text;
	if (secret) out = out.split(secret).join("[redacted]");
	return out
		.replace(
			/(bearer\s+|(?:api[-_]?key|token|secret|authorization|password)["']?\s*[:=]\s*["']?)[\w.+/-]+/gi,
			"$1[redacted]",
		)
		.replace(/\/\/[^\s/@"']+@/g, "//[redacted]@")
		.replace(/\s+/g, " ")
		.trim();
}

function httpFailure(
	provider: string,
	model: string,
	status: number,
	statusText: string,
	body: string,
	secret?: string,
	retryAfterMs?: number,
): Error {
	let message = `${provider}/${model}: HTTP ${status}${statusText ? ` ${statusText}` : ""}`;
	if (status === 401 || status === 403)
		message += " (credential rejected; check the configured API key)";
	if (status === 429) message += " (rate limited)";
	const snippet = sanitize(body, secret).slice(0, 200);
	if (snippet) message += ` — ${snippet}`;
	if (RETRYABLE_STATUS.has(status))
		return new TransientError(message, status, retryAfterMs);
	return new Error(message);
}

function remoteFailure(
	provider: string,
	model: string,
	detail: string,
	secret?: string,
): Error {
	const status = Number(detail.slice(0, 48).match(/\b([1-5]\d{2})\b/)?.[1]);
	if (Number.isFinite(status))
		return httpFailure(provider, model, status, "", detail, secret);
	const message = `${provider}/${model}: ${sanitize(detail, secret).slice(0, 200) || "provider request failed"}`;
	if (NETWORK_PATTERN.test(detail)) return new TransientError(message);
	return new Error(message);
}

function retryAfterMs(header: string | null): number | undefined {
	if (!header) return undefined;
	const seconds = Number(header);
	const ms = Number.isFinite(seconds)
		? seconds * 1000
		: Date.parse(header) - Date.now();
	if (Number.isNaN(ms)) return undefined;
	return Math.min(Math.max(ms, 0), RETRY_AFTER_CAP_MS);
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(new Error("Request aborted"));
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("Request aborted"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function normalizeStop(reason: unknown): string | undefined {
	if (typeof reason !== "string" || !reason) return undefined;
	const flat = reason.replace(/[_-]/g, "").toLowerCase();
	if (flat === "length" || flat === "maxtokens" || flat === "maxoutputtokens")
		return "length";
	if (flat === "stop" || flat === "endturn" || flat === "stopsequence")
		return "stop";
	if (flat === "tooluse" || flat === "toolcalls" || flat === "functioncall")
		return "toolUse";
	return reason;
}

function jsonObject(value: unknown): Record<string, unknown> {
	if (typeof value === "object" && value !== null && !Array.isArray(value))
		return value as Record<string, unknown>;
	return {};
}

function parseArgs(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		if (!value.trim()) return {};
		try {
			return jsonObject(JSON.parse(value));
		} catch {
			return {
				_error: "tool arguments were not valid JSON",
				_raw: value.slice(0, 2000),
			};
		}
	}
	return jsonObject(value);
}

function textOf(messages: Msg[]): string {
	return messages.at(-1)?.text ?? "";
}

async function eventStream(
	response: Response,
	signal: AbortSignal,
	onEvent: (event: Record<string, unknown>) => void,
): Promise<void> {
	if (!response.body) throw new Error("Provider returned an empty stream");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let complete = false;
	const processFrame = (frame: string) => {
		for (const line of frame.split("\n")) {
			if (!line.startsWith("data:")) continue;
			const data = line.slice(5).trim();
			if (data === "[DONE]") {
				complete = true;
				continue;
			}
			try {
				const event = jsonObject(JSON.parse(data));
				const choices = Array.isArray(event.choices) ? event.choices : [];
				if (
					choices.some(
						(rawChoice) => jsonObject(rawChoice).finish_reason != null,
					)
				)
					complete = true;
				onEvent(event);
			} catch (error) {
				if (error instanceof SyntaxError)
					throw new Error("Provider returned malformed stream data");
				throw error;
			}
		}
	};
	const abort = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", abort, { once: true });
	try {
		while (true) {
			if (signal.aborted) throw new Error("Request aborted");
			const { value, done } = await reader.read();
			if (done) break;
			buffer = (buffer + decoder.decode(value, { stream: true })).replace(
				/\r\n/g,
				"\n",
			);
			for (;;) {
				const split = buffer.indexOf("\n\n");
				if (split < 0) break;
				const frame = buffer.slice(0, split);
				buffer = buffer.slice(split + 2);
				processFrame(frame);
			}
		}
		buffer = (buffer + decoder.decode()).replace(/\r\n/g, "\n");
		if (buffer.trim()) processFrame(buffer);
		if (!complete) throw new Error("Provider stream ended before completion");
	} catch (error) {
		if (signal.aborted) throw new Error("Request aborted");
		throw error;
	} finally {
		signal.removeEventListener("abort", abort);
		reader.releaseLock();
	}
}

export class Provider {
	private readonly retryAttempts: number;
	private readonly retryBaseMs: number;
	constructor(
		private readonly planModels: string[] = [],
		private readonly planFetch?: typeof fetch,
		retry: RetryOptions = {},
	) {
		this.retryAttempts = retry.attempts ?? 3;
		this.retryBaseMs = retry.baseDelayMs ?? 1000;
	}

	private async withRetry<T>(
		signal: AbortSignal,
		run: (markStreamed: () => void) => Promise<T>,
	): Promise<T> {
		let streamed = false;
		const markStreamed = () => {
			streamed = true;
		};
		for (let attempt = 1; ; attempt++) {
			try {
				return await run(markStreamed);
			} catch (error) {
				if (signal.aborted) throw new Error("Request aborted");
				if (!(error instanceof TransientError)) throw error;
				if (streamed)
					throw new Error(
						`${error.message} (stream failed after partial output; not retried)`,
					);
				if (attempt >= this.retryAttempts)
					throw new Error(
						`${error.message} (retries exhausted after ${attempt} attempts)`,
					);
				const base = this.retryBaseMs * 2 ** (attempt - 1);
				const delay =
					error.retryAfterMs ??
					Math.min(base + Math.random() * base * 0.25, RETRY_AFTER_CAP_MS);
				await sleepWithAbort(delay, signal);
			}
		}
	}
	chatGPT(
		r: PlanRequest,
		key: string,
		signal: AbortSignal,
		delta: (text: string) => void,
	) {
		return this.streamPi(
			"openai",
			r.id,
			r.system,
			r.messages,
			r.tools,
			key,
			signal,
			delta,
			true,
		);
	}
	models(): string[] {
		const models = DEFAULT_MODELS.filter((qualified) => {
			const slash = qualified.indexOf("/");
			return Boolean(
				modelCatalog.getModel(
					qualified.slice(0, slash),
					qualified.slice(slash + 1),
				),
			);
		});
		models.unshift(...this.planModels.map((id) => `chatgpt/${id}`));
		models.push("mock/local");
		if (process.env.RUPTURE_BASE_URL) models.push("compatible/local");
		return models;
	}

	limit(model: string): number {
		if (model.startsWith("chatgpt/"))
			model =
				"openai/" +
				(model === "chatgpt/auto"
					? (this.planModels[0] ?? "auto")
					: model.slice(8));
		const slash = model.indexOf("/");
		if (slash > 0) {
			const entry = modelCatalog.getModel(
				model.slice(0, slash),
				model.slice(slash + 1),
			);
			if (entry?.contextWindow) return entry.contextWindow;
		}
		const bare = modelCatalog.getModel(
			model.startsWith("claude-") ? "anthropic" : "openai",
			model,
		);
		if (bare?.contextWindow) return bare.contextWindow;
		return 32_000;
	}

	async stream(
		model: string,
		system: string,
		messages: Msg[],
		tools: Tool[],
		signal: AbortSignal,
		onDelta: (s: string) => void,
	): Promise<StreamResult> {
		if (signal.aborted) throw new Error("Request aborted");
		if (model.startsWith("chatgpt/"))
			return planStream(
				{ id: model.slice(8), system, messages, tools },
				signal,
				onDelta,
			);
		if (model === "mock/local")
			return this.mockStream(messages, signal, onDelta);

		const provider = model.startsWith("compatible/")
			? "compatible"
			: model.startsWith("anthropic/") || model.startsWith("claude-")
				? "anthropic"
				: "openai";
		const id = model.includes("/")
			? model.slice(model.indexOf("/") + 1)
			: model;
		const apiKey =
			provider === "compatible"
				? process.env.RUPTURE_API_KEY
				: provider === "anthropic"
					? process.env.ANTHROPIC_API_KEY
					: process.env.OPENAI_API_KEY;
		if (!apiKey && provider !== "compatible")
			throw new Error(
				`${provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"} is not configured`,
			);
		if (provider === "compatible" && !process.env.RUPTURE_BASE_URL)
			throw new Error("RUPTURE_BASE_URL is not configured");
		if (provider !== "compatible") {
			if (!apiKey)
				throw new Error(
					`${provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"} is not configured`,
				);
			return this.streamPi(
				provider,
				id,
				system,
				messages,
				tools,
				apiKey,
				signal,
				onDelta,
			);
		}

		const baseUrl = process.env.RUPTURE_BASE_URL;
		if (!baseUrl) throw new Error("RUPTURE_BASE_URL is not configured");
		const url = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
		const headers: Record<string, string> = {
			"content-type": "application/json",
		};
		if (apiKey) headers.authorization = `Bearer ${apiKey}`;
		const body = this.openAiBody(id, system, messages, tools);
		return this.withRetry(signal, async (markStreamed) => {
			let response: Response;
			try {
				response = await fetch(url, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
					signal,
				});
			} catch (error) {
				if (
					signal.aborted ||
					(error instanceof Error && error.name === "AbortError")
				)
					throw new Error("Request aborted");
				const code =
					(error as { code?: string }).code ??
					((error as Error).cause as { code?: string } | undefined)?.code;
				throw new TransientError(
					`compatible/${id}: provider could not be reached${code ? ` (${code})` : ""}`,
				);
			}
			if (!response.ok)
				throw httpFailure(
					"compatible",
					id,
					response.status,
					response.statusText,
					await response.text().catch(() => ""),
					apiKey,
					retryAfterMs(response.headers.get("retry-after")),
				);

			const out: Msg = {
				role: "assistant",
				text: "",
				calls: [],
				raw: { provider: "compatible", model: id },
			};
			let inputTokens = 0;
			let outputTokens = 0;
			let finishReason: string | undefined;
			let providerRaw: Record<string, unknown> = {};
			const pendingCalls = new Map<
				number,
				{ id: string; name: string; arguments: string }
			>();
			try {
				await eventStream(response, signal, (event) => {
					providerRaw = { ...providerRaw, ...event };
					const usage = jsonObject(event.usage);
					if (usage.prompt_tokens !== undefined)
						inputTokens = Number(usage.prompt_tokens);
					if (usage.completion_tokens !== undefined)
						outputTokens = Number(usage.completion_tokens);
					const choices = Array.isArray(event.choices) ? event.choices : [];
					const choice = jsonObject(choices[0]);
					if (typeof choice.finish_reason === "string")
						finishReason = choice.finish_reason;
					const delta = jsonObject(choice.delta);
					if (typeof delta.content === "string") {
						out.text += delta.content;
						markStreamed();
						onDelta(delta.content);
					}
					const streamedCalls = Array.isArray(delta.tool_calls)
						? delta.tool_calls
						: [];
					for (const rawToolCall of streamedCalls) {
						const toolCall = jsonObject(rawToolCall);
						const index = Number(toolCall.index ?? 0);
						const current = pendingCalls.get(index) ?? {
							id: `call_${index}`,
							name: "",
							arguments: "",
						};
						if (toolCall.id) current.id = String(toolCall.id);
						const fn = jsonObject(toolCall.function);
						if (typeof fn.name === "string") current.name += fn.name;
						if (typeof fn.arguments === "string")
							current.arguments += fn.arguments;
						pendingCalls.set(index, current);
					}
				});
			} catch (error) {
				if (
					signal.aborted ||
					(error instanceof Error && error.message === "Request aborted")
				)
					throw new Error("Request aborted");
				if (
					error instanceof Error &&
					NETWORK_PATTERN.test(`${error.name} ${error.message}`)
				)
					throw new TransientError(
						`compatible/${id}: ${sanitize(error.message, apiKey).slice(0, 200)}`,
					);
				throw error;
			}
			out.calls = [...pendingCalls.values()].map((call) => ({
				id: call.id,
				name: call.name,
				args: parseArgs(call.arguments),
			}));
			out.raw = { ...jsonObject(out.raw), ...providerRaw };
			return {
				message: out,
				tokens: inputTokens + outputTokens,
				cost: 0,
				stopReason: normalizeStop(finishReason),
			};
		});
	}

	private async streamPi(
		provider: "openai" | "anthropic",
		id: string,
		system: string,
		messages: Msg[],
		tools: Tool[],
		apiKey: string,
		signal: AbortSignal,
		onDelta: (s: string) => void,
		subscription = false,
	): Promise<StreamResult> {
		const anthropic = provider === "anthropic";
		const catalogModel = modelCatalog.getModel(provider, id);
		const baseUrl = subscription
			? "https://api.openai.com/v1"
			: anthropic
				? (process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com")
				: (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1");
		const useLocalCompat = anthropic
			? Boolean(process.env.ANTHROPIC_BASE_URL)
			: Boolean(process.env.OPENAI_BASE_URL);
		const api = subscription
			? "openai-responses"
			: useLocalCompat && !anthropic
				? "openai-completions"
				: (catalogModel?.api ??
					(anthropic ? "anthropic-messages" : "openai-completions"));
		const model = catalogModel
			? ({ ...catalogModel, api, baseUrl } as PiModel<Api>)
			: ({
					id,
					name: id,
					api,
					provider,
					baseUrl,
					input: ["text"],
					contextWindow: 32_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					reasoning: false,
				} as PiModel<Api>);
		const context = {
			systemPrompt: system,
			messages: messages.map((message) =>
				this.toPiMessage(message, provider, id),
			),
			tools: tools as PiTool[],
		};
		const label = subscription ? "chatgpt" : provider;
		return this.withRetry(signal, async (markStreamed) => {
			const stream = streamPiSimple(model, context, {
				apiKey,
				fetch: subscription ? this.planFetch : undefined,
				signal,
				maxRetries: 0,
			});
			try {
				for await (const event of stream) {
					if (event.type === "text_delta") {
						markStreamed();
						onDelta(event.delta);
					}
					if (event.type === "error") {
						if (event.reason === "aborted")
							throw new Error("Request aborted");
						throw remoteFailure(
							label,
							id,
							event.error.errorMessage ?? "provider request failed",
							apiKey,
						);
					}
				}
			} catch (error) {
				if (signal.aborted) throw new Error("Request aborted");
				if (error instanceof TransientError) throw error;
				if (
					error instanceof Error &&
					(error.message === "Request aborted" ||
						error.message.startsWith(`${label}/${id}:`))
				)
					throw error;
				throw remoteFailure(
					label,
					id,
					error instanceof Error ? error.message : String(error),
					apiKey,
				);
			}
			const result = await stream.result();
			const text = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("");
			const calls = result.content
				.filter((block) => block.type === "toolCall")
				.map((call) => ({
					id: call.id,
					name: call.name,
					args: call.arguments,
				}));
			return {
				message: { role: "assistant", text, calls, raw: result },
				tokens: result.usage.totalTokens,
				cost: result.usage.cost.total,
				stopReason: normalizeStop(result.stopReason),
			};
		});
	}

	private toPiMessage(
		message: Msg,
		provider: "openai" | "anthropic",
		model: string,
	): PiMessage {
		if (message.role === "user")
			return { role: "user", content: message.text, timestamp: Date.now() };
		if (message.role === "tool")
			return {
				role: "toolResult",
				toolCallId: message.id ?? "",
				toolName: message.name ?? "",
				content: [{ type: "text", text: message.text }],
				isError: false,
				timestamp: Date.now(),
			};
		const raw = jsonObject(message.raw);
		if (
			raw.role === "assistant" &&
			Array.isArray(raw.content) &&
			raw.api &&
			raw.provider
		)
			return raw as unknown as PiMessage;
		return {
			role: "assistant",
			content: [
				...(message.text
					? [{ type: "text" as const, text: message.text }]
					: []),
				...(message.calls ?? []).map((call) => ({
					type: "toolCall" as const,
					id: call.id,
					name: call.name,
					arguments: call.args,
				})),
			],
			api:
				provider === "anthropic" ? "anthropic-messages" : "openai-completions",
			provider,
			model,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: message.calls?.length ? "toolUse" : "stop",
			timestamp: Date.now(),
		} as AssistantMessage;
	}

	private openAiBody(
		model: string,
		system: string,
		messages: Msg[],
		tools: Tool[],
	) {
		const transcript: Record<string, unknown>[] = [];
		if (system) transcript.push({ role: "system", content: system });
		for (const message of messages) {
			if (message.role === "tool") {
				transcript.push({
					role: "tool",
					tool_call_id: message.id ?? "",
					...(message.name ? { name: message.name } : {}),
					content: message.text,
				});
			} else if (message.role === "assistant" && message.calls?.length) {
				transcript.push({
					role: "assistant",
					content: message.text || null,
					tool_calls: message.calls.map((call) => ({
						id: call.id,
						type: "function",
						function: { name: call.name, arguments: JSON.stringify(call.args) },
					})),
				});
			} else {
				transcript.push({
					role: message.role,
					content: message.text,
				});
			}
		}
		return {
			model,
			messages: transcript,
			stream: true,
			stream_options: { include_usage: true },
			...(tools.length
				? {
						tools: tools.map((tool) => ({
							type: "function",
							function: {
								name: tool.name,
								description: tool.description,
								parameters: tool.parameters,
							},
						})),
					}
				: {}),
		};
	}

	private async mockStream(
		messages: Msg[],
		signal: AbortSignal,
		onDelta: (s: string) => void,
	): Promise<StreamResult> {
		if (signal.aborted) throw new Error("Request aborted");
		const last = messages.at(-1);
		const response: Msg = {
			role: "assistant",
			text: "",
			calls: [],
			raw: { provider: "mock", model: "local" },
		};
		if (
			last?.role === "tool" &&
			messages.some(
				(message) =>
					message.role === "assistant" &&
					message.calls?.some((call) => call.name === "read"),
			)
		) {
			response.text = last.text;
		} else if (textOf(messages) === "demo") {
			response.calls = [
				{ id: "mock_read_1", name: "read", args: { path: "README.md" } },
			];
		} else response.text = textOf(messages);
		if (response.text) onDelta(response.text);
		return {
			message: response,
			tokens: 0,
			cost: 0,
			stopReason: response.calls?.length ? "toolUse" : "stop",
		};
	}
}
