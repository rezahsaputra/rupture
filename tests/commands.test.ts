import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Command, expandCommand, loadCommands } from "../src/commands";

const roots: string[] = [];
async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "rupture-commands-test-"));
	roots.push(dir);
	const root = join(dir, "repo");
	const home = join(dir, "home");
	const projectDir = join(root, ".rupture", "commands");
	const globalDir = join(home, "commands");
	await mkdir(projectDir, { recursive: true });
	await mkdir(globalDir, { recursive: true });
	return { dir, root, home, projectDir, globalDir };
}

afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
	);
});

function cmd(template: string): Command {
	return { name: "x", description: "", template, source: "project" };
}

describe("loadCommands", () => {
	test("missing dirs yield an empty list", async () => {
		const dir = await mkdtemp(join(tmpdir(), "rupture-commands-test-"));
		roots.push(dir);
		expect(loadCommands(join(dir, "repo"), join(dir, "home"))).toEqual([]);
	});

	test("loads both scopes, project wins on name clash", async () => {
		const { root, home, projectDir, globalDir } = await fixture();
		await writeFile(join(projectDir, "deploy.md"), "project deploy");
		await writeFile(join(globalDir, "deploy.md"), "global deploy");
		await writeFile(join(globalDir, "review.md"), "global review");
		const commands = loadCommands(root, home);
		expect(commands).toHaveLength(2);
		const deploy = commands.find((c) => c.name === "deploy");
		expect(deploy?.source).toBe("project");
		expect(deploy?.template).toBe("project deploy");
		expect(commands.find((c) => c.name === "review")?.source).toBe("global");
	});

	test("skips unsanitary names, built-ins, and non-md files", async () => {
		const { root, home, projectDir } = await fixture();
		await writeFile(join(projectDir, "Bad Name.md"), "x");
		await writeFile(join(projectDir, "-lead.md"), "x");
		await writeFile(join(projectDir, "under_score.md"), "x");
		await writeFile(join(projectDir, "help.md"), "x");
		await writeFile(join(projectDir, "rewind.md"), "x");
		await writeFile(join(projectDir, "notes.txt"), "x");
		await writeFile(join(projectDir, "UPPER.md"), "upper body");
		await writeFile(join(projectDir, "1fix.md"), "fix body");
		const names = loadCommands(root, home)
			.map((c) => c.name)
			.sort();
		expect(names).toEqual(["1fix", "upper"]);
	});

	test("ignores files over 64 KiB", async () => {
		const { root, home, projectDir } = await fixture();
		await writeFile(join(projectDir, "big.md"), "a".repeat(64 * 1024 + 1));
		await writeFile(join(projectDir, "small.md"), "a".repeat(64 * 1024));
		expect(loadCommands(root, home).map((c) => c.name)).toEqual(["small"]);
	});

	test("# heading line becomes description, rest is template", async () => {
		const { root, home, projectDir } = await fixture();
		await writeFile(
			join(projectDir, "ship.md"),
			"#  Ship it \nstep one\nstep two",
		);
		const [ship] = loadCommands(root, home);
		expect(ship?.description).toBe("Ship it");
		expect(ship?.template).toBe("step one\nstep two");
	});

	test("without heading: first nonempty line truncated to 80, whole content as template", async () => {
		const { root, home, projectDir } = await fixture();
		const long = "b".repeat(100);
		const content = `\n\n${long}\ntail`;
		await writeFile(join(projectDir, "long.md"), content);
		const [c] = loadCommands(root, home);
		expect(c?.description).toBe("b".repeat(80));
		expect(c?.template).toBe(content);
	});

	test("heading description is capped at 80 chars", async () => {
		const { root, home, projectDir } = await fixture();
		await writeFile(join(projectDir, "cap.md"), `# ${"c".repeat(100)}\nbody`);
		const [c] = loadCommands(root, home);
		expect(c?.description).toBe("c".repeat(80));
		expect(c?.template).toBe("body");
	});

	test("skips a symlinked commands dir", async () => {
		const { dir, root, home, projectDir, globalDir } = await fixture();
		const real = join(dir, "real");
		await mkdir(real);
		await writeFile(join(real, "evil.md"), "evil");
		await writeFile(join(globalDir, "safe.md"), "safe");
		await rm(projectDir, { recursive: true });
		await symlink(real, projectDir, "junction");
		const names = loadCommands(root, home).map((c) => c.name);
		expect(names).toEqual(["safe"]);
	});
});

describe("expandCommand", () => {
	test("$ARGUMENTS gets the raw args string", () => {
		expect(expandCommand(cmd("run $ARGUMENTS now"), "  a   b ")).toBe(
			"run   a   b  now",
		);
	});

	test("$1..$9 take whitespace-split tokens, missing become empty", () => {
		expect(expandCommand(cmd("<$1|$2|$3>"), "  alpha   beta  ")).toBe(
			"<alpha|beta|>",
		);
		expect(expandCommand(cmd("$9!"), "1 2 3 4 5 6 7 8 nine")).toBe("nine!");
		expect(expandCommand(cmd("$1"), "")).toBe("");
	});

	test("$$ escapes a literal dollar", () => {
		expect(expandCommand(cmd("cost $$5"), "x")).toBe("cost $5");
		expect(expandCommand(cmd("$$ARGUMENTS"), "x")).toBe("$ARGUMENTS");
		expect(expandCommand(cmd("$$1 vs $1"), "one")).toBe("$1 vs one");
	});

	test("no other substitution", () => {
		expect(expandCommand(cmd("$0 $x $10"), "a b")).toBe("$0 $x a0");
	});
});
