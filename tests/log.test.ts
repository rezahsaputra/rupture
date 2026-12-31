import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Log } from "../src/log";

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0))
		rmSync(r, { recursive: true, force: true });
});

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "rupture-log-"));
	roots.push(dir);
	return dir;
}

function lines(path: string): string[] {
	return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

describe("Log", () => {
	test("disabled logger has no path and creates nothing", () => {
		const dir = join(scratch(), "never");
		const log = new Log(dir, "s1", false);
		expect(log.path).toBeUndefined();
		log.debug("a");
		log.info("b", { key: "v" });
		log.warn("c");
		log.error("d");
		log.child("scope").info("e");
		expect(existsSync(dir)).toBe(false);
	});

	test("enabled logger writes ordered lines with level and scope", () => {
		const dir = join(scratch(), "logs");
		const log = new Log(dir, "s1", true);
		expect(log.path).toBe(join(dir, "s1.log"));
		log.info("one");
		log.child("engine").warn("two", { a: 1 });
		log.child("a").child("b").error("three");
		log.debug("four");
		const out = lines(log.path as string);
		expect(out.length).toBe(4);
		expect(out[0]).toMatch(
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z INFO one$/,
		);
		expect(out[1]).toMatch(/ WARN \[engine\] two \{"a":1\}$/);
		expect(out[2]).toMatch(/ ERROR \[a\/b\] three$/);
		expect(out[3]).toMatch(/ DEBUG four$/);
	});

	test("redacts secret-like keys at any depth", () => {
		const log = new Log(join(scratch(), "logs"), "s1", true);
		log.info("creds", {
			apiKey: "hunter2",
			nested: {
				Authorization: "Bearer abc",
				list: [{ cookie: "crumb" }, { PASSWORD: "pw" }],
				token: "t0k3n-value",
				clientSecret: "shh",
				safe: "visible",
			},
		});
		const [line] = lines(log.path as string);
		for (const leak of [
			"hunter2",
			"Bearer abc",
			"crumb",
			"pw",
			"t0k3n-value",
			"shh",
		])
			expect(line).not.toContain(leak);
		expect(line).toContain('"apiKey":"[redacted]"');
		expect(line).toContain('"cookie":"[redacted]"');
		expect(line).toContain('"safe":"visible"');
	});

	test("circular data does not throw", () => {
		const log = new Log(join(scratch(), "logs"), "s1", true);
		const o: { name: string; self?: unknown } = { name: "loop" };
		o.self = o;
		expect(() => log.info("circ", o)).not.toThrow();
		const [line] = lines(log.path as string);
		expect(line).toContain('"self":"[circular]"');
	});

	test("caps a line at 2000 chars with a marker", () => {
		const log = new Log(join(scratch(), "logs"), "s1", true);
		log.info("big", { blob: "x".repeat(5000) });
		const [line] = lines(log.path as string);
		expect(line.length).toBe(2000);
		expect(line.endsWith("…")).toBe(true);
	});

	test("rotates to .1 when the file exceeds 5 MiB", async () => {
		const dir = scratch();
		const log = new Log(dir, "s1", true);
		const path = log.path as string;
		await Bun.write(path, Buffer.alloc(5 * 1024 * 1024 + 16, 0x61));
		log.info("fresh");
		expect(statSync(`${path}.1`).size).toBeGreaterThan(5 * 1024 * 1024);
		expect(statSync(path).size).toBeLessThan(1000);
		expect(lines(path)[0]).toMatch(/ INFO fresh$/);
	});

	test("fs failure disables silently and later calls are no-ops", () => {
		const dir = scratch();
		const notADir = join(dir, "file");
		writeFileSync(notADir, "occupied");
		const log = new Log(notADir, "s1", true);
		expect(typeof log.path).toBe("string");
		expect(() => log.info("first")).not.toThrow();
		expect(() => log.child("c").error("after", { token: "t" })).not.toThrow();
		expect(readFileSync(notADir, "utf8")).toBe("occupied");
	});
});
