// Run in the Compose controller, with all three isolated slots online.
import { strict as assert } from "node:assert";
import {
	mkdtempSync,
	readFileSync,
	existsSync,
	writeFileSync,
	rmSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine";
import { Provider, type Call, type Msg } from "../src/provider";
const root = mkdtempSync(join(tmpdir(), "parallel-"));
execFileSync("git", ["init", "-q", root]);
writeFileSync(join(root, "dirty.txt"), "uncommitted");
writeFileSync(join(root, ".env"), "SENSITIVE=must-not-be-copied");
const provider = new Provider();
const approve: string[] = [];
const validated = new Set<string>();
const log = (s: string) => console.log(s.slice(0, 500));
const engine = new Engine(
	root,
	join(root, ".rupture"),
	{},
	{
		log,
		delta: log,
		agents() {},
		diff() {},
		status() {},
		async ask(q) {
			approve.push(q);
			return q.includes("worker-2") ? "no" : "yes";
		},
		close() {},
	},
	"mock/local",
	provider,
);
const call = (name: string, args: Record<string, string>): Call => ({
	name,
	args,
	id: crypto.randomUUID(),
});
provider.stream = async (_model, _system, messages) => {
	const role = messages[0].text;
	const last = messages.at(-1)!;
	const answer = (text: string, calls: Call[] = []) => ({
		message: { role: "assistant", text, calls } as Msg,
		tokens: 15,
		cost: 0,
	});
	if (role === "parent") {
		if (messages.length === 1)
			return answer(
				"",
				[1, 2, 3].map((i) =>
					call("task", { role: "worker", prompt: "slot" + i }),
				),
			);
		if (last.name === "task") return answer("", [call("wait", {})]);
		assert.match(last.text, /Changes declined/);
		return answer("finished");
	}
	if (messages.length === 1)
		return answer("", [
			call("bash", {
				command:
					'test -z "$OPENAI_API_KEY" && test ! -e .env && test ! -e /var/run/docker.sock && test ! -e /workspace/.git && test "$(ls /sys/class/net)" = lo && git status --short && cat dirty.txt',
			}),
		]);
	if (last.name === "bash") {
		assert.equal(last.text.trim(), "uncommitted");
		return answer("", [
			call("write", { path: role + ".txt", content: "from " + role }),
		]);
	}
	assert.match(last.text, /Wrote/);
	validated.add(role);
	return answer("verified " + role);
};
try {
	await engine.open();
	await engine.submit("parent");
	assert.equal(approve.length, 3);
	assert.equal(validated.size, 3);
	for (const i of [1, 3])
		assert.equal(
			readFileSync(join(root, "slot" + i + ".txt"), "utf8"),
			"from slot" + i,
		);
	assert.equal(existsSync(join(root, "slot2.txt")), false);
	assert.equal(readFileSync(join(root, "dirty.txt"), "utf8"), "uncommitted");
	console.log("PASS · 3 workers isolated · 2 accepted · 1 declined");
} finally {
	await engine.close();
	rmSync(root, { recursive: true, force: true });
}
