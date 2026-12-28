import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { remote } from "../src/remote";
import { startWorker } from "../src/worker";
import { Tools } from "../src/tools";

const dirs: string[] = [];
const workers: { close(): Promise<void> }[] = [];

async function setup() {
	if (process.platform === "win32")
		throw new Error("These tests require Unix sockets");
	const dir = await mkdtemp(path.join(os.tmpdir(), "rupture-worker-"));
	dirs.push(dir);
	const slot = path.join(dir, "slot");
	const work = path.join(slot, "work");
	await mkdir(work, { recursive: true });
	const tools = new Tools(
		work,
		async (_op, text) => text,
		async () => true,
		async () => {},
	);
	const worker = await startWorker(slot, tools);
	workers.push(worker);
	return { slot, work };
}

afterEach(async () => {
	await Promise.all(workers.splice(0).map((worker) => worker.close()));
	await Promise.all(
		dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

describe("worker socket", () => {
	test("runs file tools and bash inside slot/work", async () => {
		const { slot, work } = await setup();
		const signal = new AbortController().signal;
		expect(
			await remote(
				slot,
				"write",
				{ path: "hello.txt", content: "worker file" },
				signal,
			),
		).toBe("Wrote hello.txt");
		expect(await readFile(path.join(work, "hello.txt"), "utf8")).toBe(
			"worker file",
		);
		const output = await remote(
			slot,
			"bash",
			{ command: "printf 'shell result' > shell.txt && printf done" },
			signal,
		);
		expect(output).toBe("done");
		expect(await readFile(path.join(work, "shell.txt"), "utf8")).toBe(
			"shell result",
		);
	});

	test("rejects tools outside the worker allowlist", async () => {
		const { slot } = await setup();
		await expect(
			remote(slot, "anchor", { text: "no" }, new AbortController().signal),
		).rejects.toThrow("not available");
	});

	test("can listen before work exists and binds Tools when work is prepared", async () => {
		const dir = await mkdtemp(
			path.join(os.tmpdir(), "rupture-worker-late-work-"),
		);
		dirs.push(dir);
		const slot = path.join(dir, "slot");
		await mkdir(slot);
		const worker = await startWorker(slot);
		workers.push(worker);
		await mkdir(path.join(slot, "work"));
		expect(
			await remote(
				slot,
				"write",
				{ path: "late.txt", content: "ready" },
				new AbortController().signal,
			),
		).toBe("Wrote late.txt");
		expect(await readFile(path.join(slot, "work", "late.txt"), "utf8")).toBe(
			"ready",
		);
	});

	test("forwards abort to a running shell", async () => {
		const { slot } = await setup();
		const controller = new AbortController();
		const started = Date.now();
		const pending = remote(
			slot,
			"bash",
			{ command: "while :; do :; done" },
			controller.signal,
		);
		setTimeout(() => controller.abort(), 100);
		await expect(pending).rejects.toThrow("cancelled");
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});
