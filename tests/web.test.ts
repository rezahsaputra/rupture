import { afterAll, describe, expect, test } from "bun:test";
import { fetchPage, isPrivateAddress } from "../src/web";

const MARKER = "… [truncated]";
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => {
	for (const server of servers) server.stop(true);
});
function serve(
	handler: (req: Request) => Response | Promise<Response>,
): string {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
	servers.push(server);
	return `http://127.0.0.1:${server.port}`;
}
const local = { allowLocal: true };

describe("isPrivateAddress", () => {
	const privates = [
		"127.0.0.1",
		"127.255.255.255",
		"10.0.0.1",
		"172.16.0.1",
		"172.31.255.255",
		"192.168.1.1",
		"169.254.169.254",
		"0.0.0.0",
		"::1",
		"::",
		"fe80::1",
		"febf::1",
		"fc00::1",
		"fdff:abcd::1",
		"::ffff:127.0.0.1",
		"::ffff:10.1.2.3",
		"::ffff:192.168.0.5",
	];
	const publics = [
		"8.8.8.8",
		"1.1.1.1",
		"172.15.0.1",
		"172.32.0.1",
		"192.169.0.1",
		"169.253.0.1",
		"2607:f8b0::200e",
		"fec0::1",
		"fe00::1",
		"::ffff:8.8.8.8",
		"not-an-ip",
		"example.com",
		"999.1.1.1",
	];
	for (const ip of privates)
		test(`${ip} is private`, () => expect(isPrivateAddress(ip)).toBe(true));
	for (const ip of publics)
		test(`${ip} is public`, () => expect(isPrivateAddress(ip)).toBe(false));
});

describe("fetchPage", () => {
	test("extracts HTML title and body text", async () => {
		const html = [
			"<!doctype html><html><head>",
			"<title>Rupture &amp; Co</title>",
			"<style>body { color: red }</style>",
			"<script>var hidden = 1;</script>",
			"</head><body>",
			"<!-- invisible -->",
			"<h1>Hello&nbsp;World</h1>",
			'<p>5 &lt; 6 &amp;&amp; 7 &gt; 2, &quot;q&quot;, it&#39;s, &#65;&#x42;</p>',
			"<noscript>enable js</noscript><template>tmpl</template>",
			"</body></html>",
		].join("\n");
		const base = serve(
			() => new Response(html, { headers: { "Content-Type": "text/html" } }),
		);
		const page = await fetchPage(base, local);
		expect(page.status).toBe(200);
		expect(page.title).toBe("Rupture & Co");
		expect(page.text).toBe(
			`Rupture & Co Hello World 5 < 6 && 7 > 2, "q", it's, AB`,
		);
		expect(page.text).not.toMatch(/\s\s/);
	});

	test("pretty-prints JSON", async () => {
		const payload = { a: 1, nested: { b: [1, 2] } };
		const base = serve(() => Response.json(payload));
		const page = await fetchPage(base, local);
		expect(page.title).toBeUndefined();
		expect(page.text).toBe(JSON.stringify(payload, null, 2));
	});

	test("follows a 2-hop redirect chain, resolving relative Location", async () => {
		const base = serve((req) => {
			const path = new URL(req.url).pathname;
			if (path === "/start")
				return new Response(null, { status: 302, headers: { Location: "mid" } });
			if (path === "/mid")
				return new Response(null, { status: 301, headers: { Location: "/end" } });
			if (path === "/end")
				return new Response("made it", {
					headers: { "Content-Type": "text/plain" },
				});
			return new Response("nope", { status: 404 });
		});
		const page = await fetchPage(`${base}/start`, local);
		expect(page.status).toBe(200);
		expect(page.text).toBe("made it");
		expect(page.url).toBe(`${base}/end`);
	});

	test("rejects more than 5 redirects", async () => {
		const base = serve(
			() =>
				new Response(null, { status: 302, headers: { Location: "/loop" } }),
		);
		await expect(fetchPage(`${base}/loop`, local)).rejects.toThrow(
			/too many redirects/,
		);
	});

	test("blocks loopback without allowLocal, before connecting", async () => {
		let hits = 0;
		const base = serve(() => {
			hits++;
			return new Response("x");
		});
		const saved = process.env.RUPTURE_WEB_ALLOW_LOCAL;
		delete process.env.RUPTURE_WEB_ALLOW_LOCAL;
		try {
			await expect(fetchPage(base)).rejects.toThrow(/private/);
		} finally {
			if (saved !== undefined) process.env.RUPTURE_WEB_ALLOW_LOCAL = saved;
		}
		expect(hits).toBe(0);
	});

	test("RUPTURE_WEB_ALLOW_LOCAL=1 permits loopback", async () => {
		const base = serve(
			() => new Response("ok", { headers: { "Content-Type": "text/plain" } }),
		);
		const saved = process.env.RUPTURE_WEB_ALLOW_LOCAL;
		process.env.RUPTURE_WEB_ALLOW_LOCAL = "1";
		try {
			expect((await fetchPage(base)).text).toBe("ok");
		} finally {
			if (saved === undefined) delete process.env.RUPTURE_WEB_ALLOW_LOCAL;
			else process.env.RUPTURE_WEB_ALLOW_LOCAL = saved;
		}
	});

	test("rejects userinfo URLs without echoing credentials", async () => {
		const err: unknown = await fetchPage(
			"http://bob:s3cret@127.0.0.1:9/",
			local,
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toContain("credentials");
		expect((err as Error).message).not.toContain("s3cret");
	});

	test("truncates to maxChars with marker", async () => {
		const body = "abc".repeat(200);
		const base = serve(
			() => new Response(body, { headers: { "Content-Type": "text/plain" } }),
		);
		const page = await fetchPage(base, { ...local, maxChars: 50 });
		expect(page.text).toBe(body.slice(0, 50) + MARKER);
	});

	test("non-2xx returns status with body capped at 2000 chars", async () => {
		const html = `<html><head><title>Err</title></head><body>${"x".repeat(5000)}</body></html>`;
		const base = serve(
			() =>
				new Response(html, {
					status: 404,
					headers: { "Content-Type": "text/html" },
				}),
		);
		const page = await fetchPage(base, local);
		expect(page.status).toBe(404);
		expect(page.title).toBe("Err");
		expect(page.text.endsWith(MARKER)).toBe(true);
		expect(page.text.length).toBeLessThanOrEqual(2000 + MARKER.length);
	});

	test("rejects non-http(s) schemes", async () => {
		await expect(fetchPage("file:///etc/passwd", local)).rejects.toThrow(
			/http\/https only/,
		);
		await expect(fetchPage("ftp://example.com/", local)).rejects.toThrow(
			/http\/https only/,
		);
	});

	test("rejects unsupported content types", async () => {
		const base = serve(
			() =>
				new Response(new Uint8Array([0, 1, 2]), {
					headers: { "Content-Type": "application/octet-stream" },
				}),
		);
		await expect(fetchPage(base, local)).rejects.toThrow(
			/unsupported content type/,
		);
	});
});
