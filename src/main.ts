import { readFileSync, existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { Engine } from "./engine";
import { Core } from "./core";
import { Provider } from "./provider";
import { startUI, type UI } from "./ui";
import { Sessions } from "./session";

const schema = z
	.object({
		model: z.string().min(1).optional(),
		lsp: z
			.record(
				z.string(),
				z.object({
					command: z.string().min(1),
					args: z.array(z.string()).default([]),
					env: z.record(z.string(), z.string()).optional(),
					extensions: z.array(z.string()),
				}),
			)
			.optional(),
		mcp: z
			.record(
				z.string(),
				z
					.object({
						command: z.string().min(1).optional(),
						args: z.array(z.string()).optional(),
						env: z.record(z.string(), z.string()).optional(),
						url: z.url({ protocol: /^https?$/ }).optional(),
					})
					.refine((x) => !!x.command !== !!x.url),
			)
			.optional(),
	})
	.strict();
function config(path: string) {
	if (!existsSync(path)) return {};
	if (!lstatSync(path).isFile() || lstatSync(path).size > 256 * 1024)
		throw Error("Invalid config " + path);
	try {
		return schema.parse(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		throw Error("Check JSON configuration in " + path);
	}
}
const usage =
	"rupture [--resume] [--model provider/id] [--print] [prompt] | doctor";
async function main() {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(2),
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			model: { type: "string" },
			resume: { type: "boolean" },
			print: { type: "boolean", short: "p" },
		},
	});
	if (values.help) {
		console.log(usage);
		return;
	}
	const root = resolve(process.env.RUPTURE_ROOT || process.cwd());
	const workspace = process.env.RUPTURE_WORKSPACE_ID || root;
	const home = resolve(process.env.RUPTURE_HOME || join(homedir(), ".rupture"));
	const projectDir = join(root, ".rupture");
	if (existsSync(projectDir) && lstatSync(projectDir).isSymbolicLink())
		throw Error("Unsafe .rupture symlink");
	const global = config(join(home, "config.json")),
		local = config(join(projectDir, "config.json"));
	const servers = {
		mcp: { ...global.mcp, ...local.mcp },
		lsp: {
			blood: { command: "blood", args: ["lsp"], extensions: [".blood"] },
			typescript: {
				command: "typescript-language-server",
				args: ["--stdio"],
				extensions: [".ts", ".tsx", ".js", ".jsx"],
			},
			...global.lsp,
			...local.lsp,
		},
	};
	const model =
		values.model ||
		process.env.RUPTURE_MODEL ||
		local.model ||
		global.model ||
		(process.env.OPENAI_API_KEY
			? "openai/gpt-5.4-mini"
			: process.env.ANTHROPIC_API_KEY
				? "anthropic/claude-haiku-4-5"
				: process.env.RUPTURE_BASE_URL
					? "compatible/local"
					: "mock/local");
	const prompt = positionals.join(" ");
	if (prompt === "doctor") {
		const c = new Core("doctor", "main");
		try {
			if ((await c.send("permit", { name: "write" })) !== "ask")
				throw Error("Core self-check failed");
			console.log(
				"Blood core OK · Bun " +
					Bun.version +
					" · " +
					process.platform +
					"/" +
					process.arch,
			);
			for (const name of [
				"blood",
				"git",
				"rg",
				"bash",
				"typescript-language-server",
			]) {
				console.log(name, Bun.which(name) ?? "missing");
				if (!Bun.which(name)) process.exitCode = 1;
			}
			console.log(
				"Workspace",
				workspace,
				"\nModel",
				model,
				"\nMCP servers",
				Object.keys(servers.mcp).join(", ") || "none",
			);
			console.log(
				"Isolated workers",
				[1, 2, 3].filter((i) =>
					existsSync(
						join(
							process.env.RUPTURE_SLOTS || "/slots",
							String(i),
							".rupture-worker.sock",
						),
					),
				).length + "/3",
			);
		} finally {
			c.close();
		}
		return;
	}
	const resume = values.resume
		? new Sessions(home, workspace).list()[0]
		: undefined;
	if (values.resume && !resume) throw Error("No sessions to resume");
	const provider = new Provider();
	const headless =
		values.print || !process.stdin.isTTY || !process.stdout.isTTY;
	if (headless && !prompt) throw Error(usage);
	let engine: Engine,
		ui: UI,
		closing = false,
		opened = false;
	let active = Promise.resolve();
	const quit = async () => {
		if (closing) return;
		closing = true;
		engine?.cancel();
		ui?.close();
		await active.catch(() => {});
		await engine?.close();
	};
	const submit = (text: string) => {
		if (!opened || closing) return;
		if (text === "/quit" || text === "/exit") {
			void quit();
			return;
		}
		const pending = engine
			.submit(text)
			.catch((e) =>
				ui.log("**Error** · " + (e instanceof Error ? e.message : String(e))),
			);
		active = Promise.all([active, pending]).then(() => {});
	};
	if (headless) {
		const noop = () => {};
		ui = {
			log: (s) => {
				if (opened && prompt.startsWith("/")) console.log(s);
			},
			delta: noop,
			status: noop,
			agents: noop,
			diff: noop,
			close: noop,
			ask: async () => {
				console.error("Non-interactive approval denied");
				return "no";
			},
		};
	} else {
		ui = await startUI({
			workspace: basename(workspace.replaceAll("\\", "/")),
			models: [...new Set([model, ...provider.models()])],
			submit,
			cancel: () => engine?.cancel(),
			exit: () => void quit(),
		});
	}
	try {
		engine = new Engine(root, home, servers, ui, model, provider, workspace);
		await engine.open(resume);
		opened = true;
		if (headless) {
			process.once("SIGINT", () => engine.cancel());
			const answer = await engine.submit(prompt);
			if (answer !== undefined) console.log(answer);
			await quit();
		} else {
			process.once("SIGTERM", () => void quit());
			if (model === "mock/local")
				ui.log(
					"**Offline demo** · Type `demo` to read README.md. Use /model to switch providers.",
				);
			if (prompt) submit(prompt);
		}
	} catch (e) {
		await quit();
		throw e;
	}
}
main().catch((e) => {
	console.error("Rupture · " + (e instanceof Error ? e.message : String(e)));
	process.exitCode = 1;
});
