import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Mode = "plan" | "ask" | "auto-edit" | "full-auto";
export type Decision = "allow" | "ask" | "deny";
export type Rule = {
	rule: string;
	kind: "allow" | "deny";
	source: "global" | "project" | "session";
};

type Kind = "allow" | "deny";
type Scope = "global" | "project";
type Store = { mode?: Mode; allow: string[]; deny: string[] };

const MODES: ReadonlySet<string> = new Set([
	"plan",
	"ask",
	"auto-edit",
	"full-auto",
]);

function load(file: string): Store {
	const store: Store = { allow: [], deny: [] };
	try {
		const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (typeof raw !== "object" || raw === null || Array.isArray(raw))
			return store;
		const data = raw as Record<string, unknown>;
		if (typeof data.mode === "string" && MODES.has(data.mode))
			store.mode = data.mode as Mode;
		for (const kind of ["allow", "deny"] as const) {
			const rules: unknown = data[kind];
			if (!Array.isArray(rules)) continue;
			for (const rule of rules)
				if (typeof rule === "string") pushUnique(store[kind], rule);
		}
	} catch {
		// Missing or malformed settings file: treat it as empty.
	}
	return store;
}

function pushUnique(list: string[], rule: string): boolean {
	if (list.includes(rule)) return false;
	list.push(rule);
	return true;
}

function dropRule(list: string[], rule: string): boolean {
	const at = list.indexOf(rule);
	if (at === -1) return false;
	list.splice(at, 1);
	return true;
}

function toolOf(action: string): string {
	const at = action.indexOf(":");
	return at === -1 ? action : action.slice(0, at);
}

function glob(pattern: string): RegExp {
	const source = pattern.replace(/[.*+?^${}()|[\]\\]/g, (char) =>
		char === "*" ? "[^]*" : char === "?" ? "[^]" : `\\${char}`,
	);
	return new RegExp(`^${source}$`);
}

function matches(rule: string, action: string): boolean {
	const at = rule.indexOf(":");
	if (at === -1) return rule === toolOf(action);
	if (rule.slice(0, at) !== toolOf(action)) return false;
	const split = action.indexOf(":");
	return glob(rule.slice(at + 1)).test(
		split === -1 ? "" : action.slice(split + 1),
	);
}

export class Permissions {
	mode: Mode;
	private readonly files: Record<Scope, string>;
	private readonly projectDir: string;
	private readonly stores: Record<Scope, Store>;
	private readonly session: Store = { allow: [], deny: [] };

	constructor(root: string, home: string) {
		this.projectDir = join(root, ".rupture");
		this.files = {
			global: join(home, "settings.json"),
			project: join(this.projectDir, "settings.json"),
		};
		this.stores = {
			global: load(this.files.global),
			project: load(this.files.project),
		};
		this.mode = this.stores.project.mode ?? this.stores.global.mode ?? "ask";
	}

	decide(action: string): Decision {
		if (this.matchAny("deny", action)) return "deny";
		if (this.mode === "plan") return "deny";
		if (this.mode === "full-auto") return "allow";
		const tool = toolOf(action);
		if (this.mode === "auto-edit" && (tool === "write" || tool === "edit"))
			return "allow";
		if (this.matchAny("allow", action)) return "allow";
		return "ask";
	}

	allowAlways(rule: string): void {
		if (!this.persist("project", (store) => pushUnique(store.allow, rule)))
			pushUnique(this.session.allow, rule);
	}

	add(kind: Kind, rule: string, scope: Scope): void {
		if (!this.persist(scope, (store) => pushUnique(store[kind], rule)))
			pushUnique(this.session[kind], rule);
	}

	remove(rule: string): void {
		dropRule(this.session.allow, rule);
		dropRule(this.session.deny, rule);
		for (const scope of ["global", "project"] as const)
			this.persist(scope, (store) => {
				const allow = dropRule(store.allow, rule);
				return dropRule(store.deny, rule) || allow;
			});
	}

	rules(): Rule[] {
		const sources: [Rule["source"], Store][] = [
			["global", this.stores.global],
			["project", this.stores.project],
			["session", this.session],
		];
		const out: Rule[] = [];
		for (const kind of ["deny", "allow"] as const)
			for (const [source, store] of sources)
				for (const rule of store[kind]) out.push({ rule, kind, source });
		return out;
	}

	private matchAny(kind: Kind, action: string): boolean {
		return [this.stores.global, this.stores.project, this.session].some(
			(store) => store[kind].some((rule) => matches(rule, action)),
		);
	}

	private persist(scope: Scope, mutate: (store: Store) => boolean): boolean {
		if (scope === "project" && this.linkedProjectDir()) return false;
		const file = this.files[scope];
		const store = load(file);
		if (mutate(store)) {
			const data: Record<string, unknown> = {};
			if (store.mode) data.mode = store.mode;
			if (store.allow.length) data.allow = store.allow;
			if (store.deny.length) data.deny = store.deny;
			try {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, `${JSON.stringify(data, null, "\t")}\n`);
			} catch {
				return false;
			}
		}
		this.stores[scope] = store;
		return true;
	}

	private linkedProjectDir(): boolean {
		try {
			return lstatSync(this.projectDir).isSymbolicLink();
		} catch {
			// No .rupture directory yet: persisting may create it.
			return false;
		}
	}
}
