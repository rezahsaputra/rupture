import { lookup } from "node:dns/promises";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_CHARS = 200_000;
const MAX_REDIRECTS = 5;
const BYTE_CAP = 2 * 1024 * 1024;
const ERROR_BODY_CAP = 2000;
const MARKER = "… [truncated]";
const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

function parseIPv4(input: string): number[] | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(input);
	if (!m) return null;
	const octets = m.slice(1).map(Number);
	return octets.every((n) => n <= 255) ? octets : null;
}

function parseIPv6(input: string): number[] | null {
	let s = input;
	const zone = s.indexOf("%");
	if (zone !== -1) s = s.slice(0, zone);
	if (!s.includes(":")) return null;
	if (s.includes(".")) {
		const last = s.lastIndexOf(":");
		const v4 = parseIPv4(s.slice(last + 1));
		if (!v4) return null;
		const hi = ((v4[0] << 8) | v4[1]).toString(16);
		const lo = ((v4[2] << 8) | v4[3]).toString(16);
		s = `${s.slice(0, last + 1)}${hi}:${lo}`;
	}
	const halves = s.split("::");
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const fill = 8 - head.length - tail.length;
	if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
	const groups = [
		...head,
		...Array(halves.length === 2 ? fill : 0).fill("0"),
		...tail,
	];
	const bytes: number[] = [];
	for (const group of groups) {
		if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
		const value = Number.parseInt(group, 16);
		bytes.push(value >> 8, value & 0xff);
	}
	return bytes;
}

function isPrivateV4(octets: number[]): boolean {
	const [a, b] = octets;
	return (
		a === 0 || // unspecified / "this network"
		a === 10 ||
		a === 127 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 169 && b === 254)
	);
}

/**
 * True when `ip` is a literal IPv4/IPv6 address in a loopback, private,
 * link-local, unique-local, or unspecified range (IPv4-mapped/-compatible
 * IPv6 included). Non-IP input returns false.
 */
export function isPrivateAddress(ip: string): boolean {
	const v4 = parseIPv4(ip);
	if (v4) return isPrivateV4(v4);
	const v6 = parseIPv6(ip);
	if (!v6) return false;
	if (v6.slice(0, 15).every((b) => b === 0) && (v6[15] === 0 || v6[15] === 1))
		return true; // :: and ::1
	if (v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff)
		return isPrivateV4(v6.slice(12)); // IPv4-mapped ::ffff:a.b.c.d
	if (v6.slice(0, 12).every((b) => b === 0)) return isPrivateV4(v6.slice(12)); // IPv4-compatible (deprecated)
	if ((v6[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique-local
	if (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
	return false;
}

/** URL for display in errors/results: userinfo stripped, never credentials. */
function redacted(u: URL): string {
	if (!u.username && !u.password) return u.href;
	const clean = new URL(u.href);
	clean.username = "";
	clean.password = "";
	return clean.href;
}

function parseHttpUrl(raw: string): URL {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		throw new Error(`invalid URL: ${raw.replace(/\/\/[^/@?#]*@/, "//")}`);
	}
	if (u.protocol !== "http:" && u.protocol !== "https:")
		throw new Error(
			`unsupported URL scheme "${u.protocol.slice(0, -1)}" (http/https only): ${redacted(u)}`,
		);
	if (u.username || u.password)
		throw new Error(`URL with embedded credentials rejected: ${redacted(u)}`);
	return u;
}

/** SSRF guard: resolve the host and reject any private/local destination. */
async function assertPublicHost(hostname: string, shown: string): Promise<void> {
	const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	const deny = () =>
		new Error(`blocked: host resolves to a private/local address: ${shown}`);
	if (host === "localhost" || host.endsWith(".localhost")) throw deny();
	if (parseIPv4(host) || parseIPv6(host)) {
		if (isPrivateAddress(host)) throw deny();
		return;
	}
	let records: { address: string }[];
	try {
		records = await lookup(host, { all: true });
	} catch {
		throw new Error(`DNS lookup failed for ${shown}`);
	}
	if (records.length === 0)
		throw new Error(`DNS lookup returned no addresses for ${shown}`);
	for (const record of records)
		if (isPrivateAddress(record.address)) throw deny();
}

function decodeEntities(s: string): string {
	return s.replace(
		/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g,
		(match, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
			if (hex || dec) {
				try {
					return String.fromCodePoint(Number.parseInt(hex ?? dec ?? "0", hex ? 16 : 10));
				} catch {
					return match;
				}
			}
			return NAMED_ENTITIES[(name ?? "").toLowerCase()] ?? match;
		},
	);
}

function htmlTitle(html: string): string | undefined {
	const m = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
	if (!m) return undefined;
	const title = decodeEntities(m[1]).replace(/\s+/g, " ").trim();
	return title || undefined;
}

function htmlToText(html: string): string {
	const stripped = html
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
		.replace(/<[^>]+>/g, " ");
	return decodeEntities(stripped).replace(/\s+/g, " ").trim();
}

function processBody(
	bytes: Uint8Array,
	contentType: string,
	shown: string,
): { title?: string; text: string } {
	const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
	const charset = /charset=([\w-]+)/i.exec(contentType)?.[1];
	const decode = () => {
		try {
			return new TextDecoder(charset ?? "utf-8").decode(bytes);
		} catch {
			return new TextDecoder().decode(bytes);
		}
	};
	if (mime === "text/html" || mime === "application/xhtml+xml") {
		const html = decode();
		return { title: htmlTitle(html), text: htmlToText(html) };
	}
	if (mime === "application/json" || mime.endsWith("+json")) {
		const raw = decode();
		try {
			return { text: JSON.stringify(JSON.parse(raw), null, 2) };
		} catch {
			return { text: raw };
		}
	}
	if (mime.startsWith("text/")) return { text: decode() };
	if (!mime && !bytes.subarray(0, 1024).includes(0)) return { text: decode() };
	throw new Error(
		`unsupported content type ${mime ? `"${mime}"` : "(undeclared binary)"}: ${shown}`,
	);
}

function netError(err: unknown, u: URL, timeoutMs: number): Error {
	const name = err instanceof Error ? err.name : "";
	if (name === "TimeoutError" || name === "AbortError")
		return new Error(`request timed out after ${timeoutMs}ms: ${redacted(u)}`);
	const message = err instanceof Error ? err.message : String(err);
	return new Error(`fetch failed for ${redacted(u)}: ${message}`);
}

function redirectTarget(res: Response): string | null {
	return res.status >= 300 && res.status < 400
		? res.headers.get("location")
		: null;
}

/**
 * Fetch a web page with SSRF protection and return readable text.
 * http/https only; the host of the initial request and of every redirect hop
 * is resolved and rejected if any address is private/loopback/link-local,
 * unless allowLocal (or RUPTURE_WEB_ALLOW_LOCAL=1). Body reads stop at 2 MiB.
 */
export async function fetchPage(
	url: string,
	opts: { maxChars?: number; timeoutMs?: number; allowLocal?: boolean } = {},
): Promise<{ url: string; status: number; title?: string; text: string }> {
	const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const allowLocal =
		opts.allowLocal ?? process.env.RUPTURE_WEB_ALLOW_LOCAL === "1";
	let current = parseHttpUrl(url);
	const signal = AbortSignal.timeout(timeoutMs); // one deadline across all hops
	const step = async (): Promise<Response> => {
		if (!allowLocal) await assertPublicHost(current.hostname, redacted(current));
		try {
			return await fetch(current.href, {
				redirect: "manual",
				signal,
				headers: {
					"User-Agent": "rupture",
					Accept: "text/html,text/plain,application/json",
				},
			});
		} catch (err) {
			throw netError(err, current, timeoutMs);
		}
	};
	let hops = 0;
	let res = await step();
	let location = redirectTarget(res);
	while (location !== null) {
		await res.body?.cancel().catch(() => {});
		if (++hops > MAX_REDIRECTS)
			throw new Error(`too many redirects (>${MAX_REDIRECTS}): ${redacted(current)}`);
		let next: URL;
		try {
			next = new URL(location, current);
		} catch {
			throw new Error(`invalid redirect location from ${redacted(current)}`);
		}
		current = parseHttpUrl(next.href);
		res = await step();
		location = redirectTarget(res);
	}

	let received = 0;
	let capped = false;
	const chunks: Uint8Array[] = [];
	const reader = res.body?.getReader();
	if (reader) {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				chunks.push(value);
				received += value.length;
				if (received > BYTE_CAP) {
					capped = true;
					await reader.cancel().catch(() => {});
					break;
				}
			}
		} catch (err) {
			throw netError(err, current, timeoutMs);
		}
	}
	let body = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.length;
	}
	if (body.length > BYTE_CAP) body = body.subarray(0, BYTE_CAP);

	const ok = res.status >= 200 && res.status < 300;
	let processed: { title?: string; text: string };
	try {
		processed = processBody(
			body,
			res.headers.get("content-type") ?? "",
			redacted(current),
		);
	} catch (err) {
		if (ok) throw err;
		processed = { text: "" };
	}
	const cap = ok ? maxChars : Math.min(maxChars, ERROR_BODY_CAP);
	let text = processed.text;
	if (capped || text.length > cap) text = text.slice(0, cap) + MARKER;
	return {
		url: redacted(current),
		status: res.status,
		title: processed.title,
		text,
	};
}
