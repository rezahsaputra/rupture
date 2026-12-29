import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, SignJWT } from "jose";
import { Account, startLogin, verifyIdentity } from "../src/account";
import { Provider } from "../src/provider";
const scope = "openid offline_access resource.invoke chatgpt.tokens.use.direct";
const key = await generateKeyPair("RS256");
async function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "rupture-login-"));
	const requests: URLSearchParams[] = [];
	let grants = scope;
	const account = new Account(
		dir,
		async (body) => {
			requests.push(body);
			return {
				access_token: "access-" + requests.length,
				refresh_token: "refresh-" + requests.length,
				scope: grants,
				token_type: "Bearer",
				expires_in: 3600,
				id_token: "id",
			};
		},
		async (_id, client, nonce) => {
			expect(client).toBe("issued");
			expect(nonce).toBeTruthy();
			return "subject";
		},
	);
	const login = async () => {
		const attempt = account.begin();
		const callback = new URL(attempt.url.searchParams.get("redirect_uri")!);
		callback.search = new URLSearchParams({
			state: attempt.url.searchParams.get("state")!,
			code: "example",
			client_id: "issued",
		}).toString();
		return account.finish(attempt, callback);
	};
	return {
		dir,
		requests,
		account,
		login,
		deny: () => {
			grants = "openid";
		},
		close: () => rmSync(dir, { recursive: true, force: true }),
	};
}
test("ChatGPT login binds host, state and consent, stores only in account directory", async () => {
	const f = await fixture();
	try {
		const a = f.account.begin();
		expect(a.url.origin).toBe("https://auth.openai.com");
		expect(a.url.searchParams.get("agent_name_hint")).toBe("Rupture");
		expect(a.url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(a.url.searchParams.get("client_id")).toBe("dynamic_agent_client");
		expect(a.url.searchParams.get("ext_agent_host_id")).toBe(
			f.account.begin().url.searchParams.get("ext_agent_host_id"),
		);
		expect(a.url.searchParams.has("code_verifier")).toBe(false);
		await expect(
			f.account.finish(
				a,
				new URL("http://127.0.0.1:1455/auth/callback?state=wrong&code=bad"),
			),
		).rejects.toThrow();
		expect(f.requests.length).toBe(0);
		await f.login();
		expect(f.requests[0].get("code_verifier")).toBeTruthy();
		expect(await f.account.access()).toBe("access-1");
		expect(f.account.status()).toBe("connected");
		if (process.platform === "linux")
			expect(statSync(join(f.dir, "account.json")).mode & 0o777).toBe(0o600);
		f.account.logout();
		expect(f.account.status()).toBe("signed-out");
		expect(f.account.begin().url.searchParams.get("client_id")).toBe("issued");
		expect(readFileSync(join(f.dir, "account.json"), "utf8")).not.toContain(
			"refresh-1",
		);
		await expect(f.account.access()).rejects.toThrow();
		f.deny();
		await expect(f.login()).rejects.toThrow(/permission/);
		expect(f.account.status()).toBe("signed-out");
	} finally {
		f.close();
	}
});
test("verify identity validates signature, nonce and audience", async () => {
	const jwt = await new SignJWT({ nonce: "nonce" })
		.setProtectedHeader({ alg: "RS256" })
		.setIssuer("https://auth.openai.com")
		.setSubject("subject")
		.setAudience("issued")
		.setExpirationTime("2m")
		.sign(key.privateKey);
	expect(await verifyIdentity(jwt, "issued", "nonce", key.publicKey)).toBe(
		"subject",
	);
	await expect(
		verifyIdentity(jwt, "issued", "wrong", key.publicKey),
	).rejects.toThrow();
	await expect(
		verifyIdentity(jwt, "wrong", "nonce", key.publicKey),
	).rejects.toThrow();
});
test("rotating refresh is serialized and logout removes secrets", async () => {
	const f = await fixture();
	try {
		await f.login();
		const later = Date.now() + 3700_000;
		expect(
			await Promise.all([f.account.access(later), f.account.access(later)]),
		).toEqual(["access-2", "access-2"]);
		expect(f.requests.length).toBe(2);
		expect(f.requests[1].get("refresh_token")).toBe("refresh-1");
		expect(f.requests[1].get("client_id")).toBe("issued");
	} finally {
		f.close();
	}
});
test("loopback callback refuses mismatched state before successful exchange", async () => {
	const f = await fixture();
	try {
		const pending = startLogin(f.account, 0, 5000);
		const u = new URL(pending.url.searchParams.get("redirect_uri")!);
		u.searchParams.set("state", "bad");
		expect((await fetch(u)).status).toBe(400);
		u.searchParams.set("state", pending.url.searchParams.get("state")!);
		u.searchParams.set("client_id", "issued");
		u.searchParams.set("code", "test");
		expect((await fetch(u)).ok).toBe(true);
		await pending.done;
		expect(f.account.status()).toBe("connected");
	} finally {
		f.close();
	}
});
test("logout revokes the latest grant and clears local tokens even when offline", async () => {
	const f = await fixture();
	try {
		await f.login();
		await f.account.access(Date.now() + 3700_000);
		const posted: string[] = [];
		expect(
			await f.account.disconnect(async (form) => {
				posted.push(form.toString());
				return true;
			}),
		).toBe(true);
		expect(posted).toEqual([
			"token=refresh-2&token_type_hint=refresh_token&client_id=issued",
		]);
		expect(f.account.status()).toBe("signed-out");
		await f.login();
		expect(
			await f.account.disconnect(async () => {
				throw Error("offline");
			}),
		).toBe(false);
		expect(f.account.status()).toBe("signed-out");
	} finally {
		f.close();
	}
});
test("plan inference uses the pinned Responses endpoint, streaming and no storage", async () => {
	const requests: Request[] = [];
	const provider = new Provider(
		[],
		Object.assign(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				requests.push(new Request(input, init));
				return new Response(
					'data: {"type":"response.completed","response":{"id":"resp_test","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":0,"total_tokens":1}}}\n\n',
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			},
			{ preconnect: fetch.preconnect },
		),
	);
	const answer = await provider.chatGPT(
		{
			id: "gpt-5.4-mini",
			system: "test",
			messages: [{ role: "user", text: "Hi" }],
			tools: [],
		},
		"simulated-access",
		new AbortController().signal,
		() => {},
	);
	expect(requests).toHaveLength(1);
	expect(requests[0].url).toBe("https://api.openai.com/v1/responses");
	expect(requests[0].headers.get("authorization")).toBe(
		"Bearer simulated-access",
	);
	expect(await requests[0].json()).toMatchObject({
		model: "gpt-5.4-mini",
		stream: true,
		store: false,
	});
	expect(answer.tokens).toBe(1);
});
test("ChatGPT model must not fall back to API key when signed out", async () => {
	const provider = new Provider();
	await expect(
		provider.stream(
			"chatgpt/gpt-5.4-mini",
			"",
			[],
			[],
			new AbortController().signal,
			() => {},
		),
	).rejects.toThrow(/rupture login/);
});
test("broker keeps tokens out of messages and passes only eligible models and streaming tool calls", async () => {
	if (process.platform !== "linux") return;
	const { serveAccount } = await import("../src/broker");
	const { planStatus, planStream } = await import("../src/subscription");
	const f = await fixture();
	const socket = join(f.dir, "subscription.sock");
	const seen: string[] = [];
	const server = serveAccount(
		f.account,
		socket,
		async (r, key, _signal, delta) => {
			expect(key).toBe("access-1");
			expect(r.id).toBe("test-model");
			delta("ok");
			return {
				message: {
					role: "assistant",
					text: "ok",
					calls: [{ name: "read", id: "1", args: { path: "README.md" } }],
				},
				cost: 123,
				tokens: 4,
			};
		},
		async () => ["test-model"],
	);
	const signal = new AbortController().signal;
	const request = { id: "auto", system: "test", messages: [], tools: [] };
	try {
		expect((await planStatus(true, socket)).state).toBe("signed-out");
		await f.login();
		expect((await planStatus(true, socket)).models).toEqual(["test-model"]);
		const result = await planStream(
			request,
			signal,
			(s) => seen.push(s),
			socket,
		);
		expect(seen).toEqual(["ok"]);
		expect(result.message.calls?.[0]?.name).toBe("read");
		expect(JSON.stringify(result)).not.toContain("access-1");
		expect(result.cost).toBe(0);
		await expect(
			planStream({ ...request, id: "unlisted" }, signal, () => {}, socket),
		).rejects.toThrow("unavailable");
		f.account.logout();
		await expect(planStream(request, signal, () => {}, socket)).rejects.toThrow(
			"rupture login",
		);
	} finally {
		await server.stop(true);
		f.close();
	}
});
