import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Command = {
	name: string;
	description: string;
	template: string;
	source: "project" | "global";
};

const MAX_SIZE = 64 * 1024;
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const BUILTINS: ReadonlySet<string> = new Set([
	"help",
	"login",
	"auth",
	"logout",
	"new",
	"sessions",
	"resume",
	"branch",
	"export",
	"compact",
	"model",
	"mode",
	"permissions",
	"undo",
	"rewind",
	"agents",
	"diff",
	"mcp",
	"lsp",
	"settings",
	"quit",
	"exit",
	"init",
	"commands",
	"usage",
	"focus",
	"spawn",
	"parallel",
	"stop",
]);

function parse(content: string): { description: string; template: string } {
	const nl = content.indexOf("\n");
	const first = (nl === -1 ? content : content.slice(0, nl)).replace(/\r$/, "");
	if (first.startsWith("# "))
		return {
			description: first.slice(2).trim().slice(0, 80),
			template: nl === -1 ? "" : content.slice(nl + 1),
		};
	const line = content.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
	return { description: line.trim().slice(0, 80), template: content };
}

function scan(dir: string, source: Command["source"]): Command[] {
	try {
		// Mirror the repo's symlink caution: never follow a linked commands dir.
		if (lstatSync(dir).isSymbolicLink()) return [];
	} catch {
		return [];
	}
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	const out: Command[] = [];
	for (const entry of entries) {
		const lower = entry.toLowerCase();
		if (!lower.endsWith(".md")) continue;
		const name = lower.slice(0, -3);
		if (!NAME.test(name) || BUILTINS.has(name)) continue;
		let content: string;
		try {
			const file = join(dir, entry);
			const stat = lstatSync(file);
			if (!stat.isFile() || stat.size > MAX_SIZE) continue;
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const { description, template } = parse(content);
		out.push({ name, description, template, source });
	}
	return out;
}

export function loadCommands(root: string, home: string): Command[] {
	const project = scan(join(root, ".rupture", "commands"), "project");
	const taken = new Set(project.map((c) => c.name));
	const global = scan(join(home, "commands"), "global").filter(
		(c) => !taken.has(c.name),
	);
	return [...project, ...global];
}

export function expandCommand(c: Command, args: string): string {
	const trimmed = args.trim();
	const tokens = trimmed === "" ? [] : trimmed.split(/\s+/);
	return c.template.replace(/\$(\$|ARGUMENTS|[1-9])/g, (_, tag: string) =>
		tag === "$" ? "$" : tag === "ARGUMENTS" ? args : (tokens[+tag - 1] ?? ""),
	);
}
