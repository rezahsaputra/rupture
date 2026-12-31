import { afterEach, describe, expect, test } from "bun:test";
import { Provider } from "../src/provider";

const originalEnv = {
	RUPTURE_BASE_URL: process.env.RUPTURE_BASE_URL,
	RUPTURE_API_KEY: process.env.RUPTURE_API_KEY,
	RUPTURE_FALLBACK_MODEL: process.env.RUPTURE_FALLBACK_MODEL,
	OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
	OPENAI_API_KEY: process.env.OPENAI_API_KEY,
	ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
	ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
	GROQ_API_KEY: process.env.GROQ_API_KEY,
};
const servers: ReturnType<typeof Bun.serve>[] = [];
type CapturedRequest = {
	model?: string;
	messages?: Array<
		Record<string, unknown> & { tool_calls?: Array<Record<string, unknown>> }
	>;
};

afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

function server(handler: (request: Request) => Response | Promise<Response>) {
	const instance = Bun.serve({ port: 0, fetch: handler });
	servers.push(instance);
	process.env.RUPTURE_BASE_URL = `http://127.0.0.1:${instance.port}/v1`;
	process.env.RUPTURE_API_KEY = "test-only-secret";
	return instance;
}

describe("Provider", () => {
	test("streams compatible text, usage, and reports per-response cost", async () => {
		server(async (request) => {
			expect(request.headers.get("authorization")).toBe(
				"Bearer test-only-secret",
			);
			const body = (await request.json()) as {
				model: string;
				stream: boolean;
				messages: unknown[];
			};
			expect(body.model).toBe("local-model");
			expect(body.stream).toBe(true);
			expect(body.messages).toHaveLength(2);
			return new Response(
				[
					'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\r\n\r\n',
					'data: {"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\r\n\r\n',
					"data: [DONE]\r\n\r\n",
				].join(""),
				{ headers: { "content-type": "text/event-stream" } },
			);
		});

		const deltas: string[] = [];
		const result = await new Provider().stream(
			"compatible/local-model",
			"system",
			[{ role: "user", text: "hello" }],
			[],
			new AbortController().signal,
			(delta) => deltas.push(delta),
		);
		expect(deltas).toEqual(["hi", "!"]);
		expect(result.message.text).toBe("hi!");
		expect(result.tokens).toBe(12);
		expect(result.cost).toBe(0);
	});

	test("streams OpenAI through Pi's native adapter against a local fake server", async () => {
		const instance = Bun.serve({
			port: 0,
			fetch: async (request) => {
				expect(request.url).toContain("/chat/completions");
				expect(request.headers.get("authorization")).toBe(
					"Bearer fake-openai-key",
				);
				const body = (await request.json()) as CapturedRequest;
				expect(body.model).toBe("gpt-4o-mini");
				return new Response(
					[
						'data: {"choices":[{"delta":{"content":"openai"},"finish_reason":null}]}\n\n',
						'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n',
						"data: [DONE]\n\n",
					].join(""),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		servers.push(instance);
		process.env.OPENAI_BASE_URL = `http://127.0.0.1:${instance.port}/v1`;
		process.env.OPENAI_API_KEY = "fake-openai-key";
		const deltas: string[] = [];
		const result = await new Provider().stream(
			"gpt-4o-mini",
			"sys",
			[{ role: "user", text: "hello" }],
			[],
			new AbortController().signal,
			(delta) => deltas.push(delta),
		);
		expect(deltas).toEqual(["openai"]);
		expect(result.message.text).toBe("openai");
		expect(result.tokens).toBe(6);
	});

	test("streams Anthropic through Pi's native adapter against a local fake server", async () => {
		const instance = Bun.serve({
			port: 0,
			fetch: async (request) => {
				expect(request.url).toContain("/v1/messages");
				expect(request.headers.get("x-api-key")).toBe("fake-anthropic-key");
				const body = (await request.json()) as CapturedRequest;
				expect(body.model).toBe("claude-3-5-sonnet-latest");
				return new Response(
					[
						'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_local","type":"message","role":"assistant","model":"claude-3-5-sonnet-latest","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
						'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
						'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"anthropic"}}\n\n',
						'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
						'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n',
						'event: message_stop\ndata: {"type":"message_stop"}\n\n',
					].join(""),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		servers.push(instance);
		process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${instance.port}`;
		process.env.ANTHROPIC_API_KEY = "fake-anthropic-key";
		const deltas: string[] = [];
		const result = await new Provider().stream(
			"claude-3-5-sonnet-latest",
			"sys",
			[{ role: "user", text: "hello" }],
			[],
			new AbortController().signal,
			(delta) => deltas.push(delta),
		);
		expect(deltas).toEqual(["anthropic"]);
		expect(result.message.text).toBe("anthropic");
		expect(result.tokens).toBe(7);
	});

	test("replays assistant tool calls and tool results on compatible requests", async () => {
		let captured: CapturedRequest = {};
		server(async (request) => {
			captured = await request.json();
			return new Response(
				'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		});
		const messages = [
			{
				role: "assistant" as const,
				text: "",
				calls: [{ id: "call_1", name: "read", args: { path: "README.md" } }],
			},
			{
				role: "tool" as const,
				text: "readme contents",
				id: "call_1",
				name: "read",
			},
		];
		await new Provider().stream(
			"compatible/local-model",
			"sys",
			messages,
			[
				{
					name: "read",
					description: "Read a file",
					parameters: {
						type: "object",
						properties: { path: { type: "string" } },
						required: ["path"],
					},
				},
			],
			new AbortController().signal,
			() => {},
		);
		expect(captured.messages?.[1]?.tool_calls?.[0]).toMatchObject({
			id: "call_1",
			function: { name: "read", arguments: '{"path":"README.md"}' },
		});
		expect(captured.messages?.[2]).toMatchObject({
			role: "tool",
			tool_call_id: "call_1",
			content: "readme contents",
		});
	});

	test("does not spread untrusted raw assistant state into compatible requests", async () => {
		let captured: CapturedRequest = {};
		let count = 0;
		server(async (request) => {
			count++;
			captured = await request.json();
			return new Response(
				'data: {"choices":[{"delta":{"content":"next"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		});
		const raw = {
			provider: "compatible",
			id: "kept",
			finish_reason: "tool_calls",
			custom: 17,
		};
		const msg = { role: "assistant" as const, text: "prior", raw };
		const output = await new Provider().stream(
			"compatible/local-model",
			"sys",
			[msg],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(count).toBe(1);
		expect(captured.messages?.[1]?.content).toBe("prior");
		expect(captured.messages?.[1]).not.toHaveProperty("custom");
		expect(captured.messages?.[1]).not.toHaveProperty("provider");
		expect(output.message.raw).toMatchObject({
			provider: "compatible",
			model: "local-model",
		});
	});

	test("does not expose secrets in HTTP errors", async () => {
		server(
			() =>
				new Response(
					JSON.stringify({
						error: { message: "request denied; key=test-only-secret" },
					}),
					{ status: 401 },
				),
		);
		await expect(
			new Provider().stream(
				"compatible/local-model",
				"",
				[{ role: "user", text: "x" }],
				[],
				new AbortController().signal,
				() => {},
			),
		).rejects.toThrow(/HTTP 401/);
	});

	test("honors cancellation", async () => {
		server(
			() =>
				new Response(new ReadableStream({ start() {} }), {
					headers: { "content-type": "text/event-stream" },
				}),
		);
		const controller = new AbortController();
		const pending = new Provider().stream(
			"compatible/local-model",
			"",
			[{ role: "user", text: "x" }],
			[],
			controller.signal,
			() => {},
		);
		setTimeout(() => controller.abort(), 20);
		await expect(pending).rejects.toThrow(/abort/i);
	});

	test("rejects a compatible stream that ends without a completion marker", async () => {
		server(
			() =>
				new Response(
					'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\r\n\r\n',
					{
						headers: { "content-type": "text/event-stream" },
					},
				),
		);
		await expect(
			new Provider().stream(
				"compatible/local-model",
				"",
				[{ role: "user", text: "x" }],
				[],
				new AbortController().signal,
				() => {},
			),
		).rejects.toThrow(/ended before completion/);
	});

	test("mock/local gives the deterministic demo tool call and otherwise echoes", async () => {
		const provider = new Provider();
		expect(provider.models()).toContain("mock/local");
		expect(provider.models()).toContain("openai/gpt-5.4-mini");
		expect(provider.models()).toContain("anthropic/claude-haiku-4-5");
		const demo = await provider.stream(
			"mock/local",
			"",
			[{ role: "user", text: "demo" }],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(demo.message.calls).toEqual([
			{ id: expect.any(String), name: "read", args: { path: "README.md" } },
		]);
		const echo = await provider.stream(
			"mock/local",
			"",
			[{ role: "user", text: "ping" }],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(echo.message.text).toBe("ping");
	});

	test("retries a 429 with Retry-After and then succeeds", async () => {
		let hits = 0;
		server(() => {
			hits++;
			if (hits === 1)
				return new Response("busy", {
					status: 429,
					headers: { "retry-after": "0" },
				});
			return new Response(
				'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		const result = await new Provider([], undefined, { baseDelayMs: 5 }).stream(
			"compatible/local-model",
			"",
			[{ role: "user", text: "x" }],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(hits).toBe(2);
		expect(result.message.text).toBe("ok");
		expect(result.stopReason).toBe("stop");
	});

	test("retries two 500s and then succeeds", async () => {
		let hits = 0;
		server(() => {
			hits++;
			if (hits < 3) return new Response("flaky", { status: 500 });
			return new Response(
				'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		const result = await new Provider([], undefined, { baseDelayMs: 5 }).stream(
			"compatible/local-model",
			"",
			[{ role: "user", text: "x" }],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(hits).toBe(3);
		expect(result.message.text).toBe("ok");
	});

	test("exhausts retries with an informative error that hides secrets", async () => {
		let hits = 0;
		server(() => {
			hits++;
			return new Response(
				JSON.stringify({
					error: { message: "denied; key=test-only-secret" },
				}),
				{ status: 429 },
			);
		});
		const error = await new Provider([], undefined, { baseDelayMs: 1 })
			.stream(
				"compatible/local-model",
				"",
				[{ role: "user", text: "x" }],
				[],
				new AbortController().signal,
				() => {},
			)
			.then(
				() => null,
				(rejection: Error) => rejection,
			);
		expect(hits).toBe(3);
		expect(error?.message).toContain("compatible/local-model");
		expect(error?.message).toContain("HTTP 429");
		expect(error?.message).toContain("rate limited");
		expect(error?.message).toContain("retries exhausted after 3 attempts");
		expect(error?.message).not.toContain("test-only-secret");
	});

	test("abort during retry backoff rejects promptly", async () => {
		server(
			() =>
				new Response("busy", {
					status: 429,
					headers: { "retry-after": "20" },
				}),
		);
		const controller = new AbortController();
		const started = Date.now();
		const pending = new Provider().stream(
			"compatible/local-model",
			"",
			[{ role: "user", text: "x" }],
			[],
			controller.signal,
			() => {},
		);
		setTimeout(() => controller.abort(), 30);
		await expect(pending).rejects.toThrow(/abort/i);
		expect(Date.now() - started).toBeLessThan(2000);
	});

	test("parses empty tool arguments as {} and contains malformed ones", async () => {
		server(
			() =>
				new Response(
					[
						'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read","arguments":""}},{"index":1,"id":"call_b","function":{"name":"write","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}\n\n',
						'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
						"data: [DONE]\n\n",
					].join(""),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const result = await new Provider().stream(
			"compatible/local-model",
			"",
			[{ role: "user", text: "x" }],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(result.message.calls).toEqual([
			{ id: "call_a", name: "read", args: {} },
			{
				id: "call_b",
				name: "write",
				args: {
					_error: "tool arguments were not valid JSON",
					_raw: '{"path":',
				},
			},
		]);
		expect(result.stopReason).toBe("toolUse");
	});

	test("surfaces stopReason length on a max-token cutoff", async () => {
		server(
			() =>
				new Response(
					[
						'data: {"choices":[{"delta":{"content":"cut"},"finish_reason":null}]}\n\n',
						'data: {"choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":3,"completion_tokens":9}}\n\n',
						"data: [DONE]\n\n",
					].join(""),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const result = await new Provider().stream(
			"compatible/local-model",
			"",
			[{ role: "user", text: "x" }],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(result.message.text).toBe("cut");
		expect(result.stopReason).toBe("length");
	});

	test("retries pi-ai requests and surfaces stopReason length", async () => {
		let hits = 0;
		const instance = Bun.serve({
			port: 0,
			fetch: async () => {
				hits++;
				if (hits === 1)
					return new Response(
						JSON.stringify({ error: { message: "overloaded" } }),
						{ status: 500 },
					);
				return new Response(
					[
						'data: {"choices":[{"delta":{"content":"pi"},"finish_reason":null}]}\n\n',
						'data: {"choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n',
						"data: [DONE]\n\n",
					].join(""),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		servers.push(instance);
		process.env.OPENAI_BASE_URL = `http://127.0.0.1:${instance.port}/v1`;
		process.env.OPENAI_API_KEY = "fake-openai-key";
		const result = await new Provider([], undefined, { baseDelayMs: 5 }).stream(
			"gpt-4o-mini",
			"sys",
			[{ role: "user", text: "hello" }],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(hits).toBe(2);
		expect(result.message.text).toBe("pi");
		expect(result.stopReason).toBe("length");
	});

	test("rejects an unknown prefix and lists the known ones", async () => {
		const error = await new Provider()
			.stream(
				"warp/core",
				"",
				[{ role: "user", text: "x" }],
				[],
				new AbortController().signal,
				() => {},
			)
			.then(
				() => null,
				(rejection: Error) => rejection,
			);
		expect(error?.message).toContain('unknown model prefix "warp/"');
		for (const prefix of [
			"chatgpt",
			"openai",
			"anthropic",
			"google",
			"groq",
			"deepseek",
			"mistral",
			"xai",
			"cerebras",
			"openrouter",
			"compatible",
			"mock",
		])
			expect(error?.message).toContain(prefix);
	});

	test("names the missing key env var for a mapped prefix", async () => {
		delete process.env.GROQ_API_KEY;
		await expect(
			new Provider().stream(
				"groq/gpt-oss-120b",
				"",
				[{ role: "user", text: "x" }],
				[],
				new AbortController().signal,
				() => {},
			),
		).rejects.toThrow(/set GROQ_API_KEY for groq\//);
	});

	test("lists a mapped provider in models() only when its key env is set", () => {
		delete process.env.GROQ_API_KEY;
		expect(new Provider().models().some((m) => m.startsWith("groq/"))).toBe(
			false,
		);
		process.env.GROQ_API_KEY = "fake-groq-key";
		expect(new Provider().models().some((m) => m.startsWith("groq/"))).toBe(
			true,
		);
	});

	test("strips #high from the compatible request and sends reasoning_effort", async () => {
		let captured: CapturedRequest & { reasoning_effort?: string } = {};
		server(async (request) => {
			captured = await request.json();
			return new Response(
				'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		await new Provider().stream(
			"compatible/local-model#high",
			"",
			[{ role: "user", text: "x" }],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(captured.model).toBe("local-model");
		expect(captured.reasoning_effort).toBe("high");
	});

	test("rejects an unknown reasoning-effort suffix", async () => {
		await expect(
			new Provider().stream(
				"compatible/local-model#ultra",
				"",
				[{ role: "user", text: "x" }],
				[],
				new AbortController().signal,
				() => {},
			),
		).rejects.toThrow(/unknown reasoning effort "#ultra"/);
	});

	test("forwards compatible reasoning_content deltas to onThinking", async () => {
		server(
			() =>
				new Response(
					[
						'data: {"choices":[{"delta":{"reasoning_content":"mull "},"finish_reason":null}]}\n\n',
						'data: {"choices":[{"delta":{"reasoning_content":"it over"},"finish_reason":null}]}\n\n',
						'data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\n',
						"data: [DONE]\n\n",
					].join(""),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const deltas: string[] = [];
		const thinking: string[] = [];
		const result = await new Provider().stream(
			"compatible/local-model",
			"",
			[{ role: "user", text: "x" }],
			[],
			new AbortController().signal,
			(delta) => deltas.push(delta),
			(chunk) => thinking.push(chunk),
		);
		expect(thinking).toEqual(["mull ", "it over"]);
		expect(deltas).toEqual(["answer"]);
		expect(result.message.text).toBe("answer");
	});

	test("falls back once after retries are exhausted and tags the result", async () => {
		const hits: Record<string, number> = {};
		server(async (request) => {
			const body = (await request.json()) as { model: string };
			hits[body.model] = (hits[body.model] ?? 0) + 1;
			if (body.model === "primary-m")
				return new Response("down", { status: 500 });
			return new Response(
				'data: {"choices":[{"delta":{"content":"rescued"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		process.env.RUPTURE_FALLBACK_MODEL = "compatible/fallback-m";
		const result = await new Provider([], undefined, { baseDelayMs: 1 }).stream(
			"compatible/primary-m",
			"",
			[{ role: "user", text: "x" }],
			[],
			new AbortController().signal,
			() => {},
		);
		expect(hits["primary-m"]).toBe(3);
		expect(hits["fallback-m"]).toBe(1);
		expect(result.message.text).toBe("rescued");
		expect(result.model).toBe("compatible/fallback-m");
	});

	test("appends the fallback failure to the original error", async () => {
		let hits = 0;
		server(() => {
			hits++;
			return new Response("down", { status: 500 });
		});
		process.env.RUPTURE_FALLBACK_MODEL = "compatible/fallback-m";
		const error = await new Provider([], undefined, { baseDelayMs: 1 })
			.stream(
				"compatible/primary-m",
				"",
				[{ role: "user", text: "x" }],
				[],
				new AbortController().signal,
				() => {},
			)
			.then(
				() => null,
				(rejection: Error) => rejection,
			);
		expect(hits).toBe(4);
		expect(error?.message).toContain("compatible/primary-m");
		expect(error?.message).toContain("retries exhausted");
		expect(error?.message).toContain(
			"(fallback compatible/fallback-m also failed)",
		);
	});

	test("does not fall back on a 401", async () => {
		let hits = 0;
		server(() => {
			hits++;
			return new Response("denied", { status: 401 });
		});
		process.env.RUPTURE_FALLBACK_MODEL = "compatible/fallback-m";
		const error = await new Provider()
			.stream(
				"compatible/primary-m",
				"",
				[{ role: "user", text: "x" }],
				[],
				new AbortController().signal,
				() => {},
			)
			.then(
				() => null,
				(rejection: Error) => rejection,
			);
		expect(hits).toBe(1);
		expect(error?.message).toContain("HTTP 401");
		expect(error?.message).not.toContain("fallback");
	});

	test("does not fall back after partial output", async () => {
		const models: string[] = [];
		server(async (request) => {
			const body = (await request.json()) as { model: string };
			models.push(body.model);
			return new Response(
				'data: {"choices":[{"delta":{"content":"part"},"finish_reason":null}]}\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		process.env.RUPTURE_FALLBACK_MODEL = "compatible/fallback-m";
		const deltas: string[] = [];
		const error = await new Provider([], undefined, { baseDelayMs: 1 })
			.stream(
				"compatible/primary-m",
				"",
				[{ role: "user", text: "x" }],
				[],
				new AbortController().signal,
				(delta) => deltas.push(delta),
			)
			.then(
				() => null,
				(rejection: Error) => rejection,
			);
		expect(deltas).toEqual(["part"]);
		expect(models).toEqual(["primary-m"]);
		expect(error?.message).toContain("ended before completion");
		expect(error?.message).not.toContain("fallback");
	});
});
