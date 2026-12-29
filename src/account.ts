import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const permission = "chatgpt.tokens.use.direct";
const keys = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
const opaque = () => randomBytes(32).toString("base64url");
const nonempty = z.string().min(1);
const tokenSchema = z.object({
	access_token: nonempty,
	refresh_token: nonempty,
	token_type: z.string().regex(/^bearer$/i),
	expires_in: z.number().positive(),
	scope: nonempty,
	id_token: nonempty.optional(),
});
const registration = z.object({
	hostId: z.string().uuid(),
	clientId: nonempty.optional(),
	subject: nonempty.optional(),
	token: z
		.object({
			access: nonempty,
			refresh: nonempty,
			expires: z.number(),
			scopes: z.array(nonempty),
		})
		.optional(),
});
type RecordData = z.infer<typeof registration>;
type Attempt = {
	url: URL;
	nonce: string;
	verifier: string;
	state: string;
	previous: RecordData;
	fresh: boolean;
};

export async function verifyIdentity(
	idToken: string,
	clientId: string,
	nonce: string,
	key: CryptoKey | JWTVerifyGetKey = keys,
) {
	const rules = {
		issuer,
		audience: clientId,
		requiredClaims: ["exp", "sub", "nonce"],
		algorithms: ["RS256"],
	};
	const verified =
		typeof key === "function"
			? await jwtVerify(idToken, key, rules)
			: await jwtVerify(idToken, key, rules);
	if (verified.payload.nonce !== nonce || !verified.payload.sub)
		throw Error("Invalid identity binding");
	return verified.payload.sub;
}
async function exchange(body: URLSearchParams): Promise<unknown> {
	const response = await fetch(issuer + "/api/accounts/oauth/token", {
		method: "POST",
		body,
		redirect: "error",
		signal: AbortSignal.timeout(20000),
	});
	if (!response.ok)
		throw Error("Authorization failed. Run rupture login again.");
	return response.json();
}
async function revoke(body: URLSearchParams): Promise<boolean> {
	for (const delay of [0, 500, 1500]) {
		if (delay) await Bun.sleep(delay);
		try {
			const res = await fetch(issuer + "/api/accounts/oauth/revoke", {
				method: "POST",
				body,
				redirect: "error",
				signal: AbortSignal.timeout(5000),
			});
			if (res.status < 500) return res.status === 200;
		} catch {
			// Retry network errors before discarding this installation's grant.
		}
	}
	return false;
}
function credentials(data: unknown, now: number) {
	const grant = tokenSchema.parse(data);
	const scopes = grant.scope.split(/\s+/);
	if (!scopes.includes(permission) || !scopes.includes("resource.invoke"))
		throw Error("ChatGPT plan permission was not granted.");
	return {
		access: grant.access_token,
		refresh: grant.refresh_token,
		expires: now + grant.expires_in * 1000,
		scopes,
	};
}

export class Account {
	private file: string;
	private refresh?: Promise<string>;
	constructor(
		private dir: string,
		private request = exchange,
		private verify = verifyIdentity,
	) {
		this.file = join(dir, "account.json");
	}
	private read(): RecordData {
		if (!existsSync(this.file)) {
			const initial = { hostId: randomUUID() };
			try {
				writeFileSync(this.file, JSON.stringify(initial), {
					flag: "wx",
					mode: 0o600,
				});
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			}
		}
		return registration.parse(JSON.parse(readFileSync(this.file, "utf8")));
	}
	private save(record: RecordData) {
		const tmp = join(this.dir, ".account-" + randomUUID());
		writeFileSync(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
		renameSync(tmp, this.file);
	}
	status() {
		const { token } = this.read();
		return token?.scopes.includes(permission) &&
			token.scopes.includes("resource.invoke")
			? token.expires <= Date.now()
				? "refresh-required"
				: "connected"
			: "signed-out";
	}
	label() {
		const { clientId, subject, token } = this.read();
		return clientId && subject && token
			? "Account " +
					createHash("sha256")
						.update(JSON.stringify([clientId, subject]))
						.digest("hex")
						.slice(0, 8)
			: undefined;
	}
	async disconnect(send = revoke) {
		const { token, clientId } = this.read();
		try {
			if (!token) return true;
			if (!clientId) return false;
			return await send(
				new URLSearchParams({
					token: token.refresh,
					token_type_hint: "refresh_token",
					client_id: clientId,
				}),
			);
		} catch {
			return false;
		} finally {
			this.logout();
		}
	}
	logout() {
		const { hostId, clientId, subject } = this.read();
		this.save({ hostId, clientId, subject });
	}
	begin(port = 1455, fresh = false): Attempt {
		const previous = this.read();
		const clientId = fresh ? undefined : previous.clientId;
		const nonce = opaque(),
			state = opaque(),
			verifier = opaque();
		const url = new URL(issuer + "/api/accounts/authorize");
		url.search = new URLSearchParams({
			client_id: clientId ?? "dynamic_agent_client",
			...(!clientId ? { agent_name_hint: "Rupture" } : {}),
			ext_agent_host_id: "urn:uuid:" + previous.hostId,
			response_type: "code",
			redirect_uri: "http://127.0.0.1:" + port + "/auth/callback",
			scope:
				"openid profile email offline_access resource.invoke " + permission,
			resource,
			state,
			nonce,
			code_challenge_method: "S256",
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		}).toString();
		return { url, nonce, state, verifier, previous, fresh };
	}
	async finish(attempt: Attempt, callback: URL) {
		const { url, previous, state, nonce, verifier, fresh } = attempt;
		const redirect = url.searchParams.get("redirect_uri")!;
		const q = callback.searchParams;
		if (
			callback.origin + callback.pathname !== redirect ||
			q.get("state") !== state ||
			q.get("error")
		)
			throw Error("Invalid or denied sign-in");
		const code = q.get("code");
		const expected = fresh ? undefined : previous.clientId;
		const clientId = q.get("client_id") ?? expected;
		if (
			!clientId ||
			clientId === "dynamic_agent_client" ||
			(expected && expected !== clientId) ||
			!code
		)
			throw Error("Invalid client registration");
		if (!previous.clientId && !previous.token)
			this.save({ hostId: previous.hostId, clientId });
		const grant = tokenSchema.parse(
			await this.request(
				new URLSearchParams({
					grant_type: "authorization_code",
					client_id: clientId,
					code,
					code_verifier: verifier,
					redirect_uri: redirect,
					resource,
				}),
			),
		);
		if (!grant.id_token) throw Error("Missing identity token");
		const subject = await this.verify(grant.id_token, clientId, nonce);
		if (!fresh && previous.subject && subject !== previous.subject)
			throw Error("Unexpected identity");
		const token = credentials(grant, Date.now());
		this.save({ hostId: previous.hostId, clientId, subject, token });
	}
	async access(now = Date.now()): Promise<string> {
		const current = this.read();
		if (
			!current.token ||
			!current.token.scopes.includes(permission) ||
			!current.token.scopes.includes("resource.invoke")
		)
			throw Error("Run rupture login");
		if (current.token.expires > now + 120000) return current.token.access;
		this.refresh ??= this.rotate(now).finally(() => {
			this.refresh = undefined;
		});
		return this.refresh;
	}
	private async rotate(now: number) {
		// Each terminal has its own broker. Serialize rotating refresh tokens across brokers.
		const release = await lock(this.dir);
		try {
			const current = this.read();
			if (!current.token || !current.clientId) throw Error("Run rupture login");
			if (current.token.expires > now + 120000) return current.token.access;
			const result = await this.request(
				new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: current.token.refresh,
					client_id: current.clientId,
					resource,
				}),
			);
			const token = credentials(result, now);
			this.save({ ...current, token });
			return token.access;
		} finally {
			release();
		}
	}
}
async function lock(dir: string) {
	if (process.platform !== "linux") return () => {};
	const child = Bun.spawn(
		[
			"flock",
			"-w",
			"25",
			join(dir, ".lock"),
			"sh",
			"-c",
			"echo ready; cat >/dev/null",
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "ignore" },
	);
	const first = await child.stdout.getReader().read();
	if (first.done) {
		child.stdin.end();
		throw Error("Login busy");
	}
	return () => child.stdin.end();
}

export function startLogin(
	account: Account,
	port = 1455,
	timeout = 180000,
	fresh = false,
) {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	let used = false;
	const listener = Bun.serve({
		hostname:
			process.env.RUPTURE_LOOPBACK_BIND === "docker" ? "0.0.0.0" : "127.0.0.1",
		port,
		idleTimeout: 40,
		async fetch(req) {
			const u = new URL(req.url);
			if (
				req.method !== "GET" ||
				u.pathname !== "/auth/callback" ||
				u.origin !== "http://127.0.0.1:" + listener.port ||
				u.searchParams.get("state") !== attempt.state ||
				used
			)
				return new Response("Invalid callback", { status: 400 });
			used = true;
			clearTimeout(timer);
			const headers = {
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
			};
			try {
				await account.finish(attempt, u);
				resolve();
				return new Response(
					"Rupture connected to ChatGPT. You can close this tab.",
					{ headers },
				);
			} catch {
				reject(
					Error(
						"Check your account and ChatGPT plan permission. Run rupture login again.",
					),
				);
				return new Response(
					"Rupture could not connect. Return to the terminal.",
					{ status: 400, headers },
				);
			}
		},
	});
	const attempt = account.begin(listener.port, fresh);
	const timer = setTimeout(() => {
		used = true;
		reject(Error("Sign-in timed out"));
	}, timeout);
	return {
		url: attempt.url,
		done: promise.finally(() => {
			clearTimeout(timer);
			void listener.stop(false);
		}),
	};
}

export const accountDir = "/home/bun/.rupture-auth";
if (import.meta.main) {
	const account = new Account(accountDir);
	const command = process.argv[2];
	try {
		if (command === "status")
			console.log(
				["Rupture ChatGPT", account.status(), account.label()]
					.filter(Boolean)
					.join(" · "),
			);
		else if (command === "logout") {
			const release = await lock(accountDir);
			try {
				const confirmed = await account.disconnect();
				console.log(
					confirmed
						? "Signed out of ChatGPT in Rupture."
						: "Signed out locally. Remote revocation was not confirmed. Disconnect Rupture in ChatGPT settings.",
				);
			} finally {
				release();
			}
		} else if (command === "login") {
			const release = await lock(accountDir);
			try {
				const pending = startLogin(
					account,
					1455,
					180000,
					process.argv[3] === "--new",
				);
				console.log(pending.url.href);
				await pending.done;
				console.log("ChatGPT plan connected to Rupture. Run rupture to start.");
			} finally {
				release();
			}
		} else throw Error("Unknown command");
	} catch {
		console.error(
			"Rupture: account operation failed. Check browser consent, plan access and callback port 1455, then retry.",
		);
		process.exitCode = 1;
	}
}
