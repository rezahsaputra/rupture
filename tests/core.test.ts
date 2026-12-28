import { test, expect } from "bun:test";
import { Core } from "../src/core";
test("Blood decides each turn, approval, context and worker limits", async () => {
	const core = new Core("test", "main");
	try {
		expect(await core.send("user", { text: "question" })).toBe("model");
		expect(await core.send("assistant", { text: "response", count: 1 })).toBe(
			"tool",
		);
		expect(await core.send("permit", { name: "bash" })).toBe("ask");
		expect(await core.send("permit", { name: "read" })).toBe("allow");
		expect(await core.send("permit", { name: "unknown" })).toBe("deny");
		expect(await core.send("result", { text: "output" })).toBe("model");
		expect(await core.send("assistant", { text: "answer" })).toBe("done");
		expect(JSON.parse(await core.send("context"))).toEqual([
			"question",
			"response",
			"output",
			"answer",
		]);
		expect(await core.send("compact", { text: "summary" })).toBe("ok");
		expect(JSON.parse(await core.send("context"))).toEqual(["summary"]);
		for (let i = 0; i < 3; i++)
			expect(await core.send("acquire")).toBe("allow");
		expect(await core.send("acquire")).toBe("deny");
		expect(await core.send("release")).toBe("ok");
		expect(await core.send("acquire")).toBe("allow");
	} finally {
		core.close();
	}
});
test("worker cannot start child or external tools, only edit in slot", async () => {
	const core = new Core("test", "worker");
	try {
		for (const name of ["task", "mcp", "merge"])
			expect(await core.send("permit", { name })).toBe("deny");
		for (const name of ["bash", "write", "edit"])
			expect(await core.send("permit", { name })).toBe("allow");
	} finally {
		core.close();
	}
});
test("Blood rejects invalid turn order and enforces budget and cancellation", async () => {
	const core = new Core("test", "main");
	try {
		await expect(core.send("result", { text: "unrequested" })).rejects.toThrow(
			"Unexpected",
		);
		await core.send("user", { text: "hello" });
		await expect(core.send("user", { text: "overlap" })).rejects.toThrow(
			"Already",
		);
		expect(await core.send("assistant", { count: 2 })).toBe("tool");
		expect(await core.send("budget", { count: 81, limit: 100 })).toBe("ok");
		expect(await core.send("result")).toBe("tool");
		expect(await core.send("result")).toBe("model");
		expect(await core.send("budget", { count: 80, limit: 100 })).toBe(
			"compact",
		);
		await core.send("cancel");
		expect(await core.send("user", { text: "hello" })).toBe("model");
	} finally {
		core.close();
	}
});
