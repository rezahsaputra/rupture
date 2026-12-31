import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Permissions } from "../src/permissions";

const roots: string[] = [];
async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "rupture-permissions-test-"));
	roots.push(dir);
	const root = join(dir, "repo");
	const home = join(dir, "home");
	await mkdir(root);
	await mkdir(home);
	return {
		dir,
		root,
		home,
		globalFile: join(home, "settings.json"),
		projectFile: join(root, ".rupture", "settings.json"),
	};
}

async function seed(file: string, data: unknown) {
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, typeof data === "string" ? data : JSON.stringify(data));
}

afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
	);
});

describe("rule matching", () => {
	test("bare tool rule matches every action of that tool", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, { allow: ["bash"] });
		const p = new Permissions(root, home);
		expect(p.decide("bash:rm -rf /")).toBe("allow");
		expect(p.decide("bash:ls")).toBe("allow");
		expect(p.decide("write")).toBe("ask");
	});

	test("glob * spans any run of characters including spaces", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, { allow: ["bash:bun test *", "mcp:docs"] });
		const p = new Permissions(root, home);
		expect(p.decide("bash:bun test tests/ui.test.ts")).toBe("allow");
		expect(p.decide("bash:bun test a b c")).toBe("allow");
		expect(p.decide("bash:bun build")).toBe("ask");
		expect(p.decide("mcp:docs")).toBe("allow");
		expect(p.decide("mcp:docs-two")).toBe("ask");
	});

	test("* also covers the empty run", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, { allow: ["bash:bun*"] });
		const p = new Permissions(root, home);
		expect(p.decide("bash:bunx biome lint")).toBe("allow");
		expect(p.decide("bash:bun")).toBe("allow");
		expect(p.decide("bash:abun")).toBe("ask");
	});

	test("match is anchored at both ends", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, { allow: ["bash:git status", "bash:*.ts"] });
		const p = new Permissions(root, home);
		expect(p.decide("bash:git status")).toBe("allow");
		expect(p.decide("bash:git status --short")).toBe("ask");
		expect(p.decide("bash:sudo git status")).toBe("ask");
		expect(p.decide("bash:cat src/main.ts")).toBe("allow");
		expect(p.decide("bash:cat src/main.ts.bak")).toBe("ask");
	});

	test("matching is case-sensitive", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, { allow: ["bash:Bun *", "Write"] });
		const p = new Permissions(root, home);
		expect(p.decide("bash:bun test")).toBe("ask");
		expect(p.decide("bash:Bun test")).toBe("allow");
		expect(p.decide("write")).toBe("ask");
	});

	test("? matches exactly one character", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, { allow: ["bash:bun?test"] });
		const p = new Permissions(root, home);
		expect(p.decide("bash:bun test")).toBe("allow");
		expect(p.decide("bash:bunxtest")).toBe("allow");
		expect(p.decide("bash:buntest")).toBe("ask");
		expect(p.decide("bash:bun  test")).toBe("ask");
	});

	test("regex metacharacters in rules stay literal", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, { allow: ["bash:echo (a|b).txt"] });
		const p = new Permissions(root, home);
		expect(p.decide("bash:echo (a|b).txt")).toBe("allow");
		expect(p.decide("bash:echo a.txt")).toBe("ask");
		expect(p.decide("bash:echo (a|b)Xtxt")).toBe("ask");
	});
});

describe("decide precedence", () => {
	test("deny beats full-auto and allow rules", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, {
			mode: "full-auto",
			allow: ["bash"],
			deny: ["bash:rm *"],
		});
		const p = new Permissions(root, home);
		expect(p.mode).toBe("full-auto");
		expect(p.decide("bash:rm -rf /")).toBe("deny");
		expect(p.decide("bash:ls")).toBe("allow");
		expect(p.decide("write")).toBe("allow");
	});

	test("plan denies every mutating action", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, { allow: ["bash", "write"] });
		const p = new Permissions(root, home);
		p.mode = "plan";
		for (const action of ["write", "edit", "merge", "bash:ls", "mcp:docs"])
			expect(p.decide(action)).toBe("deny");
	});

	test("auto-edit allows write and edit but still asks for the rest", async () => {
		const { root, home } = await fixture();
		const p = new Permissions(root, home);
		p.mode = "auto-edit";
		expect(p.decide("write")).toBe("allow");
		expect(p.decide("edit")).toBe("allow");
		expect(p.decide("bash:ls")).toBe("ask");
		expect(p.decide("merge")).toBe("ask");
		expect(p.decide("mcp:docs")).toBe("ask");
	});

	test("ask mode falls through allow rules to ask", async () => {
		const { root, home, globalFile } = await fixture();
		await seed(globalFile, { allow: ["bash:ls"] });
		const p = new Permissions(root, home);
		expect(p.mode).toBe("ask");
		expect(p.decide("bash:ls")).toBe("allow");
		expect(p.decide("bash:pwd")).toBe("ask");
	});
});

describe("mode resolution", () => {
	test("project mode overrides global, else global, else ask", async () => {
		const { root, home, globalFile, projectFile } = await fixture();
		expect(new Permissions(root, home).mode).toBe("ask");
		await seed(globalFile, { mode: "full-auto" });
		expect(new Permissions(root, home).mode).toBe("full-auto");
		await seed(projectFile, { mode: "plan" });
		expect(new Permissions(root, home).mode).toBe("plan");
	});

	test("invalid mode strings are ignored", async () => {
		const { root, home, globalFile, projectFile } = await fixture();
		await seed(globalFile, { mode: "auto-edit" });
		await seed(projectFile, { mode: "yolo" });
		expect(new Permissions(root, home).mode).toBe("auto-edit");
	});

	test("runtime mode changes stay session-scoped", async () => {
		const { root, home, globalFile } = await fixture();
		const p = new Permissions(root, home);
		p.mode = "full-auto";
		expect(p.decide("bash:anything")).toBe("allow");
		p.allowAlways("bash:ls");
		expect(new Permissions(root, home).mode).toBe("ask");
		expect(existsSync(globalFile)).toBe(false);
	});
});

describe("persistence", () => {
	test("allowAlways survives into a new instance with project source", async () => {
		const { root, home, projectFile } = await fixture();
		const p = new Permissions(root, home);
		p.allowAlways("bash:bun test *");
		expect(p.decide("bash:bun test tests/ui.test.ts")).toBe("allow");
		const raw = await readFile(projectFile, "utf8");
		expect(raw.endsWith("\n")).toBe(true);
		expect(raw).toContain('\n\t"allow"');
		const next = new Permissions(root, home);
		expect(next.decide("bash:bun test tests/ui.test.ts")).toBe("allow");
		expect(next.rules()).toEqual([
			{ rule: "bash:bun test *", kind: "allow", source: "project" },
		]);
	});

	test("allowAlways and add de-duplicate file entries", async () => {
		const { root, home, globalFile, projectFile } = await fixture();
		const p = new Permissions(root, home);
		p.allowAlways("bash:ls");
		p.allowAlways("bash:ls");
		p.add("allow", "bash:ls", "project");
		p.add("deny", "bash:rm *", "global");
		p.add("deny", "bash:rm *", "global");
		expect(JSON.parse(await readFile(projectFile, "utf8")).allow).toEqual([
			"bash:ls",
		]);
		expect(JSON.parse(await readFile(globalFile, "utf8")).deny).toEqual([
			"bash:rm *",
		]);
	});

	test("persisting merges into the existing file without dropping its mode", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, { mode: "auto-edit", deny: ["bash:rm *"] });
		const p = new Permissions(root, home);
		p.allowAlways("bash:ls");
		const saved = JSON.parse(await readFile(projectFile, "utf8"));
		expect(saved).toEqual({
			mode: "auto-edit",
			allow: ["bash:ls"],
			deny: ["bash:rm *"],
		});
	});

	test("remove deletes the rule from session and both files", async () => {
		const { root, home, globalFile, projectFile } = await fixture();
		const p = new Permissions(root, home);
		p.add("allow", "bash:ls", "global");
		p.add("deny", "bash:ls", "project");
		p.add("allow", "write", "global");
		p.remove("bash:ls");
		expect(p.decide("bash:ls")).toBe("ask");
		expect(await readFile(globalFile, "utf8")).not.toContain("bash:ls");
		expect(await readFile(projectFile, "utf8")).not.toContain("bash:ls");
		expect(new Permissions(root, home).rules()).toEqual([
			{ rule: "write", kind: "allow", source: "global" },
		]);
	});

	test("rules lists deny rules before allow rules with sources", async () => {
		const { root, home, globalFile, projectFile } = await fixture();
		await seed(globalFile, { deny: ["bash:rm *"], allow: ["bash:ls"] });
		await seed(projectFile, { allow: ["write"] });
		const p = new Permissions(root, home);
		expect(p.rules()).toEqual([
			{ rule: "bash:rm *", kind: "deny", source: "global" },
			{ rule: "bash:ls", kind: "allow", source: "global" },
			{ rule: "write", kind: "allow", source: "project" },
		]);
	});
});

describe("lenient parsing", () => {
	test("malformed JSON is ignored without throwing", async () => {
		const { root, home, globalFile, projectFile } = await fixture();
		await seed(globalFile, "{not json!!");
		await seed(projectFile, '["mode", "plan"]');
		const p = new Permissions(root, home);
		expect(p.mode).toBe("ask");
		expect(p.decide("write")).toBe("ask");
		expect(p.rules()).toEqual([]);
	});

	test("wrong-shaped fields are ignored without throwing", async () => {
		const { root, home, projectFile } = await fixture();
		await seed(projectFile, {
			mode: 42,
			allow: "bash",
			deny: [7, null, { rule: "x" }],
		});
		const p = new Permissions(root, home);
		expect(p.mode).toBe("ask");
		expect(p.decide("bash:ls")).toBe("ask");
		expect(p.rules()).toEqual([]);
	});
});

describe("symlink guard", () => {
	test("a symlinked .rupture keeps allowAlways session-only", async () => {
		const { dir, root, home, projectFile } = await fixture();
		const elsewhere = join(dir, "elsewhere");
		await mkdir(elsewhere);
		await symlink(elsewhere, join(root, ".rupture"), "junction");
		const p = new Permissions(root, home);
		p.allowAlways("bash:ls");
		expect(p.decide("bash:ls")).toBe("allow");
		expect(p.rules()).toEqual([
			{ rule: "bash:ls", kind: "allow", source: "session" },
		]);
		expect(existsSync(projectFile)).toBe(false);
		expect(existsSync(join(elsewhere, "settings.json"))).toBe(false);
		expect(new Permissions(root, home).decide("bash:ls")).toBe("ask");
	});
});
