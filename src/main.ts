import { readFileSync, existsSync, lstatSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, basename } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { planStatus, defaultPlanModel } from "./subscription";
import { Engine } from "./engine";
import type { Mode } from "./permissions";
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
						headers: z.record(z.string(), z.string()).optional(),
					})
					.refine((x) => !!x.command !== !!x.url)
					.refine((x) => !x.headers || !!x.url),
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
	"rupture [--resume] [--model provider/id] [--mode plan|ask|auto-edit|full-auto] [--print] [--output text|json] [--verbose] [--version] [prompt] | doctor | login [chatgpt|claude|status] | logout | claude\nHeadless reads the prompt from stdin (max 1 MiB) when no prompt argument is given.";
const MODES: readonly string[] = ["plan", "ask", "auto-edit", "full-auto"];
const OUTPUTS: readonly string[] = ["text", "json"];
let json = false;
async function stdinPrompt() {
	const max = 1 << 20;
	let size = 0;
	const parts: Uint8Array[] = [];
	for await (const chunk of Bun.stdin.stream()) {
		if (size < max) parts.push(chunk.subarray(0, max - size));
		size += chunk.length;
		if (size >= max) break;
	}
	return Buffer.concat(parts).toString("utf8").trim();
}
async function main() {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(2),
		allowPositionals: true,
		options: {
			help: { type: "boolean", short: "h" },
			model: { type: "string" },
			mode: { type: "string" },
			version: { type: "boolean" },
			resume: { type: "boolean" },
			session: { type: "string" },
			print: { type: "boolean", short: "p" },
			output: { type: "string" },
			verbose: { type: "boolean" },
		},
	});
	if (values.help) {
		console.log(usage);
		return;
	}
	if (values.version) {
		let version = "0.0.0-dev";
		try {
			const pkg = JSON.parse(
				readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
			);
			if (typeof pkg.version === "string" && pkg.version)
				version = pkg.version;
		} catch {
			// package.json missing or unreadable: keep the development fallback.
		}
		console.log(`rupture ${version} · Bun ${Bun.version}`);
		return;
	}
	const modeFlag = values.mode || process.env.RUPTURE_MODE || "";
	if (modeFlag && !MODES.includes(modeFlag))
		throw Error("--mode must be one of " + MODES.join(", ") + "\n" + usage);
	const mode = (modeFlag || undefined) as Mode | undefined;
	const output = values.output || "text";
	if (!OUTPUTS.includes(output))
		throw Error("--output must be one of " + OUTPUTS.join(", ") + "\n" + usage);
	if (values.verbose) process.env.RUPTURE_DEBUG = "1";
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
	const account = await planStatus();
	const connected =
		account.state !== "signed-out" && account.state !== "unavailable";
	if (
		account.state === "unavailable" &&
		!values.model &&
		!process.env.RUPTURE_MODEL &&
		!local.model &&
		!global.model
	)
		throw Error(
			"Account service unavailable. Check rupture login status or select --model explicitly.",
		);
	const model =
		values.model ||
		process.env.RUPTURE_MODEL ||
		local.model ||
		global.model ||
		(connected
			? defaultPlanModel
			: process.env.OPENAI_API_KEY
				? "openai/gpt-5.4-mini"
				: process.env.ANTHROPIC_API_KEY
					? "anthropic/claude-haiku-4-5"
					: process.env.RUPTURE_BASE_URL
						? "compatible/local"
						: "mock/local");
	let prompt = positionals.join(" ");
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
			console.log("ChatGPT plan", account.state);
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
	const resume =
		values.session ??
		(values.resume ? new Sessions(home, workspace).list()[0] : undefined);
	if (values.resume && !resume) throw Error("No sessions to resume");
	const plans =
		connected && model.startsWith("chatgpt/")
			? await planStatus(true)
			: account;
	const provider = new Provider(plans.models);
	const headless =
		values.print || !process.stdin.isTTY || !process.stdout.isTTY;
	json = headless && output === "json";
	if (headless && !prompt && !process.stdin.isTTY) prompt = await stdinPrompt();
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
		if (
			text === "/login" ||
			text === "/login chatgpt" ||
			text === "/login claude"
		) {
			if (!process.env.RUPTURE_ACCOUNT_SOCKET) {
				ui.log("Run rupture login in PowerShell.");
				return;
			}
			if (engine.isBusy) {
				ui.status("Cancel the current turn before login");
				return;
			}
			// Other terminals may update the latest session while the browser is open.
			const instance = process.env.RUPTURE_INSTANCE;
			if (
				text !== "/login claude" &&
				instance &&
				/^rupture-[a-f0-9]{12}$/.test(instance)
			) {
				try {
					writeFileSync(join(home, ".login-" + instance), engine.id, {
						flag: "wx",
						mode: 0o600,
					});
				} catch {
					ui.status("Cannot save session. Run rupture login in PowerShell.");
					return;
				}
			}
			process.exitCode = text === "/login claude" ? 43 : 42;
			void quit();
			return;
		}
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
				if (opened && !json && prompt.startsWith("/")) console.log(s);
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
		engine = new Engine(
			root,
			home,
			servers,
			ui,
			model,
			provider,
			workspace,
			mode,
		);
		await engine.open(resume);
		opened = true;
		if (headless) {
			process.once("SIGINT", () => engine.cancel());
			const answer = await engine.submit(prompt);
			if (json)
				console.log(
					JSON.stringify({
						answer: answer ?? null,
						session: engine.id,
						model,
						tokens: engine.totals.tokens,
						cost: engine.totals.cost,
					}),
				);
			else if (answer !== undefined) console.log(answer);
			await quit();
		} else {
			process.once("SIGTERM", () => void quit());
			if (model === "mock/local")
				ui.log(
					"**Offline demo** · Type `demo` to read README.md, /login for ChatGPT or /model to switch providers.",
				);
			if (prompt) submit(prompt);
		}
	} catch (e) {
		await quit();
		throw e;
	}
}
main().catch((e) => {
	const message = e instanceof Error ? e.message : String(e);
	if (json) console.log(JSON.stringify({ error: message }));
	console.error("Rupture · " + message);
	process.exitCode = 1;
});
