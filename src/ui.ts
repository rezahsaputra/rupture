import {
	BoxRenderable,
	MarkdownRenderable,
	RGBA,
	ScrollBoxRenderable,
	StyledText,
	SyntaxStyle,
	TextRenderable,
	TextareaRenderable,
	bold,
	createCliRenderer,
	dim,
	fg,
} from "@opentui/core";

export interface UI {
	reset?(previous?: string[]): void;
	log(text: string): void;
	delta(text: string): void;
	status(text: string): void;
	agents(lines: string[]): void;
	diff(text: string): void;
	metrics?(model: string, tokens: number, cost: number, session: string): void;
	ask(
		question: string,
		confirm: boolean,
		extra?: readonly string[],
	): Promise<string>;
	close(): void;
}

export interface UIActions {
	submit(input: string): void;
	cancel(): void;
	exit(): void;
	models: string[];
	workspace?: string;
}

const colors = {
	bg: "#101014",
	panel: "#17171d",
	panelAlt: "#1d1d25",
	border: "#39313a",
	red: "#e5484d",
	redBright: "#ff6b72",
	text: "#e8e6e8",
	muted: "#8c8790",
	green: "#72c995",
	blue: "#83b5f5",
	cyan: "#6fc7cf",
	yellow: "#e7bd67",
};

const inputLimit = 120000;
const logLimit = 12000;
const streamLimit = 1000000;

function clean(value: string): string {
	return (
		String(value)
			// biome-ignore lint/suspicious/noControlCharactersInRegex: Remove ANSI escape sequences from untrusted terminal text.
			.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
			// biome-ignore lint/suspicious/noControlCharactersInRegex: Preserve only printable input, tabs and newlines.
			.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
	);
}

function safeText(value: string, limit = logLimit): string {
	return clean(value).slice(0, limit);
}

function isDiffLike(text: string): boolean {
	if (text.startsWith("diff --git")) return true;
	let adds = false;
	let dels = false;
	for (const line of text.split("\n")) {
		if (line.startsWith("@@ ")) return true;
		if (line.startsWith("+++ ")) adds = true;
		else if (line.startsWith("--- ")) dels = true;
		if (adds && dels) return true;
	}
	return false;
}

// Colorize sanitized unified-diff text; call only after clean()/safeText().
function colorizeDiff(text: string): StyledText {
	const chunks: StyledText["chunks"] = [];
	const lines = text.split("\n");
	lines.forEach((line, index) => {
		const out = index < lines.length - 1 ? `${line}\n` : line;
		if (/^(\+\+\+|---|diff )/.test(line)) chunks.push(bold(dim(out)));
		else if (line.startsWith("@@")) chunks.push(dim(fg(colors.cyan)(out)));
		else if (line.startsWith("+")) chunks.push(fg(colors.green)(out));
		else if (line.startsWith("-")) chunks.push(fg(colors.red)(out));
		else chunks.push(fg(colors.text)(out));
	});
	return new StyledText(chunks);
}

function diffAware(text: string): StyledText | string {
	return isDiffLike(text) ? colorizeDiff(text) : text;
}

function label(
	renderer: any,
	content: string,
	fg = colors.text,
	options: Record<string, unknown> = {},
): TextRenderable {
	return new TextRenderable(renderer, { content, fg, ...options } as any);
}

function formatCost(value: number): string {
	return Number.isFinite(value) && value >= 0 ? `$${value.toFixed(4)}` : "—";
}

export async function startUI(
	actions: UIActions,
	suppliedRenderer?: any,
): Promise<UI> {
	const ownsRenderer = !suppliedRenderer;
	const renderer: any =
		suppliedRenderer ??
		(await createCliRenderer({ exitOnCtrlC: false, targetFps: 30 }));
	const markdownStyle = SyntaxStyle.fromStyles(
		{
			"markup.heading": { fg: RGBA.fromHex(colors.redBright), bold: true },
			"markup.heading.1": { fg: RGBA.fromHex(colors.redBright), bold: true },
			"markup.heading.2": { fg: RGBA.fromHex(colors.yellow), bold: true },
			"markup.bold": { fg: RGBA.fromHex(colors.text), bold: true },
			"markup.strong": { fg: RGBA.fromHex(colors.text), bold: true },
			"markup.italic": { fg: RGBA.fromHex(colors.text), italic: true },
			"markup.list": { fg: RGBA.fromHex(colors.redBright) },
			"markup.quote": { fg: RGBA.fromHex(colors.muted), italic: true },
			"markup.raw": { fg: RGBA.fromHex(colors.blue) },
			"markup.raw.block": { fg: RGBA.fromHex(colors.blue) },
			"markup.link": { fg: RGBA.fromHex(colors.blue), underline: true },
			"markup.link.url": { fg: RGBA.fromHex(colors.muted), underline: true },
			default: { fg: RGBA.fromHex(colors.text) },
		},
		renderer.nativeScene,
	);

	const screen = new BoxRenderable(renderer, {
		id: "rupture-screen",
		width: "100%",
		height: "100%",
		flexDirection: "column",
		gap: 0,
		backgroundColor: colors.bg,
	});
	const top = new BoxRenderable(renderer, {
		id: "rupture-header",
		width: "100%",
		height: 3,
		flexDirection: "row",
		alignItems: "center",
		paddingX: 1,
		gap: 2,
		backgroundColor: colors.panel,
		border: true,
		borderStyle: "single",
		borderColor: colors.border,
	});
	top.add(label(renderer, "◆ RUPTURE", colors.redBright, { bold: true }));
	top.add(label(renderer, "CODING AGENT", colors.muted));
	top.add(new BoxRenderable(renderer, { flexGrow: 1 }));
	let selectedModel = 0;
	const currentModel = () =>
		safeText(actions.models[selectedModel] ?? "No model selected", 80);
	const modelLabel = label(renderer, `◈ ${currentModel()}`, colors.blue);
	top.add(modelLabel);
	top.add(label(renderer, "● LIVE", colors.green, { bold: true }));

	const body = new BoxRenderable(renderer, {
		id: "rupture-body",
		width: "100%",
		flexGrow: 1,
		flexDirection: "row",
		gap: 1,
		paddingX: 1,
		paddingY: 1,
	});
	const sidebar = new BoxRenderable(renderer, {
		id: "rupture-sidebar",
		width: 23,
		minWidth: 20,
		flexDirection: "column",
		gap: 1,
		padding: 1,
		border: true,
		borderStyle: "rounded",
		borderColor: colors.border,
		backgroundColor: colors.panel,
	});
	sidebar.add(label(renderer, "WORKSPACE", colors.redBright, { bold: true }));
	const workspaceText = label(
		renderer,
		safeText(actions.workspace || "Workspace", 200),
		colors.text,
	);
	sidebar.add(workspaceText);
	sidebar.add(label(renderer, "\nSHORTCUTS", colors.redBright, { bold: true }));
	sidebar.add(
		label(
			renderer,
			"Enter   Send\nShift+↵ New line\n↑ / ↓   History\nEsc     Cancel\nCtrl+P  Commands\nCtrl+M  Model\nAlt+A   Agents\nCtrl+D  Exit",
			colors.muted,
		),
	);

	const center = new BoxRenderable(renderer, {
		id: "rupture-center",
		flexGrow: 1,
		minWidth: 16,
		flexDirection: "column",
		gap: 1,
	});
	const convoPanel = new BoxRenderable(renderer, {
		id: "rupture-conversation",
		width: "100%",
		flexGrow: 1,
		flexDirection: "column",
		padding: 1,
		border: true,
		borderStyle: "rounded",
		borderColor: colors.border,
		backgroundColor: colors.panel,
	});
	const conversationHeader = label(
		renderer,
		"  CONVERSATION  ·  ready",
		colors.redBright,
		{ bold: true },
	);
	convoPanel.add(conversationHeader);
	const history = new ScrollBoxRenderable(renderer, {
		id: "rupture-history",
		stickyScroll: true,
		stickyStart: "bottom",
		width: "100%",
		flexGrow: 1,
		flexDirection: "column",
		paddingX: 1,
		backgroundColor: colors.panel,
	});
	convoPanel.add(history);

	const editorPanel = new BoxRenderable(renderer, {
		id: "rupture-editor-panel",
		width: "100%",
		height: 7,
		flexDirection: "column",
		paddingX: 1,
		border: true,
		borderStyle: "rounded",
		borderColor: colors.red,
		backgroundColor: colors.panelAlt,
	});
	editorPanel.add(
		label(renderer, "  PROMPT  ·  type a request", colors.redBright, {
			bold: true,
		}),
	);
	const prompts: string[] = [];
	let recall = 0;
	const transcript: MarkdownRenderable[] = [];
	const editor = new TextareaRenderable(renderer, {
		id: "rupture-editor",
		width: "100%",
		height: 3,
		placeholder: "Ask Rupture to inspect, change, or explain your code…",
		placeholderColor: colors.muted,
		textColor: colors.text,
		focusedTextColor: colors.text,
		backgroundColor: colors.panelAlt,
		focusedBackgroundColor: colors.panelAlt,
		cursorColor: colors.redBright,
		wrapMode: "word",
		keyBindings: [
			{ name: "return", action: "submit" },
			{ name: "kpenter", action: "submit" },
			{ name: "return", shift: true, action: "newline" },
			{ name: "kpenter", shift: true, action: "newline" },
		],
		onSubmit: () => {
			const full = clean(editor.plainText);
			if (full.length > inputLimit)
				capNotice(`input truncated to ${inputLimit} chars`);
			const input = full.slice(0, inputLimit).trim();
			if (input) {
				if (prompts.at(-1) !== input) prompts.push(input);
				recall = prompts.length;
				actions.submit(input);
			}
			editor.clear();
		},
	} as any);
	editorPanel.add(editor);
	editorPanel.add(
		label(
			renderer,
			"  Ctrl+C cancel  ·  Ctrl+P commands  ·  Alt+A agents  ·  Esc cancel",
			colors.muted,
		),
	);
	center.add(convoPanel);
	center.add(editorPanel);

	const inspector = new BoxRenderable(renderer, {
		id: "rupture-inspector",
		width: "25%",
		minWidth: 17,
		flexDirection: "column",
		gap: 1,
		padding: 1,
		border: true,
		borderStyle: "rounded",
		borderColor: colors.border,
		backgroundColor: colors.panel,
	});
	inspector.add(label(renderer, "AGENTS", colors.redBright, { bold: true }));
	const agentBox = new BoxRenderable(renderer, {
		id: "rupture-agents",
		width: "100%",
		flexDirection: "column",
		gap: 0,
	});
	let agentNodes: TextRenderable[] = [];
	const noAgents = label(renderer, "No active agents", colors.muted);
	agentNodes.push(noAgents);
	agentBox.add(noAgents);
	inspector.add(agentBox);
	inspector.add(label(renderer, "\nDIFF", colors.redBright, { bold: true }));
	const diffBox = new ScrollBoxRenderable(renderer, {
		id: "rupture-diff",
		width: "100%",
		height: "38%",
		flexDirection: "column",
		paddingX: 1,
		border: true,
		borderStyle: "single",
		borderColor: colors.border,
		backgroundColor: colors.panelAlt,
	});
	const diffText = label(renderer, "No diff available", colors.muted);
	diffBox.add(diffText);
	inspector.add(diffBox);
	inspector.add(label(renderer, "\nSESSION", colors.redBright, { bold: true }));
	const sessionText = label(renderer, "No session metrics yet", colors.muted);
	inspector.add(sessionText);

	body.add(sidebar);
	body.add(center);
	body.add(inspector);
	const statusbar = new BoxRenderable(renderer, {
		id: "rupture-status",
		width: "100%",
		height: 1,
		flexDirection: "row",
		alignItems: "center",
		paddingX: 1,
		backgroundColor: colors.panel,
	});
	const statusText = label(renderer, "● Ready", colors.green);
	statusbar.add(statusText);
	statusbar.add(new BoxRenderable(renderer, { flexGrow: 1 }));
	const locationText = label(
		renderer,
		safeText(actions.workspace || "", 200),
		colors.muted,
	);
	statusbar.add(locationText);
	let lastStatus = "● Ready";
	let hintShown = false;
	const capNotice = (note: string): void => {
		lastStatus = safeText(note, 500);
		statusText.content = lastStatus;
	};
	const slashCommands = [
		"/help",
		"/login",
		"/auth",
		"/logout",
		"/new",
		"/sessions",
		"/resume",
		"/branch",
		"/export",
		"/compact",
		"/model",
		"/mode",
		"/permissions",
		"/undo",
		"/rewind",
		"/usage",
		"/focus",
		"/agents",
		"/diff",
		"/mcp",
		"/lsp",
		"/settings",
		"/quit",
		"/exit",
		"/commands",
		"/init",
		"/spawn",
		"/parallel",
		"/stop",
	];
	const slashMatches = (): string[] => {
		const text = editor.plainText;
		return text.startsWith("/") && !/\s/.test(text)
			? slashCommands.filter((command) => command.startsWith(text))
			: [];
	};
	const updateSlashHint = (): void => {
		const matches = slashMatches();
		if (matches.length) {
			hintShown = true;
			statusText.content = safeText(
				`matches: ${editor.plainText} → ${matches.join(" ")}`,
				500,
			);
		} else if (hintShown) {
			hintShown = false;
			statusText.content = lastStatus;
		}
	};
	screen.add(top);
	screen.add(body);
	screen.add(statusbar);

	const overlay = new BoxRenderable(renderer, {
		id: "rupture-overlay",
		position: "absolute",
		left: "15%",
		top: "15%",
		width: "70%",
		height: "70%",
		flexDirection: "column",
		gap: 1,
		padding: 1,
		border: true,
		borderStyle: "double",
		borderColor: colors.red,
		backgroundColor: colors.panelAlt,
		visible: false,
	});
	const overlayTitle = label(renderer, "DIALOG", colors.redBright, {
		bold: true,
	});
	const overlayContent = new ScrollBoxRenderable(renderer, {
		id: "rupture-overlay-content",
		width: "100%",
		flexGrow: 1,
		flexDirection: "column",
		padding: 1,
		backgroundColor: colors.panel,
	});
	let overlayNodes: TextRenderable[] = [];
	const overlayFooter = label(renderer, "", colors.muted);
	overlay.add(overlayContent);
	screen.add(overlay);
	renderer.root.add(screen);
	editor.onContentChange = () => updateSlashHint();
	editor.focus();

	let streaming: MarkdownRenderable | undefined;
	let currentAsk:
		| {
				confirm: boolean;
				always: boolean;
				resolve: (answer: string) => void;
				question: string;
				value: string;
		  }
		| undefined;
	let paletteOpen = false;
	let paletteIndex = 0;
	let closed = false;
	const commands = [
		{ label: "Show help", run: () => actions.submit("/help") },
		{ label: "Choose model", run: () => cycleModel() },
		{ label: "Continue with ChatGPT", run: () => actions.submit("/login") },
		{ label: "Account status", run: () => actions.submit("/auth") },
		{
			label: "Sign in to Claude Code",
			run: () => actions.submit("/login claude"),
		},
		{ label: "Show agents", run: () => actions.submit("/agents") },
		{ label: "Show diff", run: () => actions.submit("/diff") },
		{ label: "Cancel current run", run: () => actions.cancel() },
		{ label: "Exit Rupture", run: () => actions.exit() },
	];

	const appendMarkdown = (text: string): MarkdownRenderable => {
		const full = clean(text);
		if (full.length > logLimit)
			capNotice(`log entry truncated to ${logLimit} chars`);
		const node = new MarkdownRenderable(renderer, {
			width: "100%",
			content: full.slice(0, logLimit),
			syntaxStyle: markdownStyle,
			conceal: true,
		});
		transcript.push(node);
		history.add(node);
		return node;
	};
	const clearOverlayContent = (): void => {
		for (const node of overlayNodes) overlayContent.remove(node);
		overlayNodes = [];
	};
	const showPalette = (): void => {
		overlay.visible = true;
		overlayTitle.content = "COMMAND PALETTE";
		overlayFooter.content = "↑/↓ select  ·  Enter run  ·  Esc close";
		clearOverlayContent();
		overlayNodes.push(overlayTitle);
		overlayContent.add(overlayTitle);
		commands.forEach((command, index) => {
			const node = label(
				renderer,
				`${index === paletteIndex ? "›" : " "}  ${command.label}`,
				index === paletteIndex ? colors.redBright : colors.text,
			);
			overlayNodes.push(node);
			overlayContent.add(node);
		});
		overlayNodes.push(overlayFooter);
		overlayContent.add(overlayFooter);
	};
	const finishAsk = (answer: string): void => {
		if (!currentAsk) return;
		const ask = currentAsk;
		currentAsk = undefined;
		overlay.visible = false;
		editor.focus();
		ask.resolve(answer);
	};
	const cycleModel = (): void => {
		if (!actions.models.length) {
			statusText.content = "No models available";
			return;
		}
		selectedModel = (selectedModel + 1) % actions.models.length;
		const selected = currentModel();
		modelLabel.content = `◈ ${selected}`;
		actions.submit(`/model ${selected}`);
		statusText.content = `◈ Model: ${selected}`;
	};

	const onResize = (): void => {
		const width = Number(renderer.width ?? 80);
		const height = Number(renderer.height ?? 24);
		sidebar.visible = width >= 82;
		inspector.visible = width >= 112;
		body.paddingY = height < 20 ? 0 : 1;
		editorPanel.height = height < 15 ? 5 : height < 22 ? 6 : 7;
		editor.height = height < 15 ? 1 : height < 22 ? 2 : 3;
		overlay.left = width < 60 ? 5 : "15%";
		overlay.width = width < 60 ? "90%" : "70%";
		overlay.top = height < 16 ? 1 : "15%";
		overlay.height = height < 16 ? Math.max(7, height - 3) : "70%";
	};
	onResize();
	renderer.on?.("resize", onResize);

	const onKey = (key: any): void => {
		if (closed) return;
		const name = String(key?.name ?? "").toLowerCase();
		if (currentAsk) {
			key.preventDefault?.();
			key.stopPropagation?.();
			if (["up", "down", "pageup", "pagedown"].includes(name)) {
				overlayContent.scrollBy(
					name === "up" ? -1 : name === "down" ? 1 : name === "pageup" ? -8 : 8,
				);
				return;
			}
			if (key.ctrl && name === "c") {
				finishAsk(currentAsk.confirm ? "no" : "cancelled");
			} else if (name === "escape") {
				finishAsk(currentAsk.confirm ? "no" : "cancelled");
			} else if (
				currentAsk.confirm &&
				name === "y" &&
				!key.ctrl &&
				!key.alt &&
				!key.meta
			) {
				finishAsk("yes");
			} else if (
				currentAsk.confirm &&
				currentAsk.always &&
				name === "a" &&
				!key.ctrl &&
				!key.alt &&
				!key.meta
			) {
				finishAsk("always");
			} else if (
				currentAsk.confirm &&
				name === "n" &&
				!key.ctrl &&
				!key.alt &&
				!key.meta
			) {
				finishAsk("no");
			} else if (!currentAsk.confirm && name === "return") {
				finishAsk(currentAsk.value);
			} else if (!currentAsk.confirm && name === "backspace") {
				currentAsk.value = currentAsk.value.slice(0, -1);
				overlayFooter.content = currentAsk.value;
			} else if (!currentAsk.confirm && !key.ctrl && !key.alt && !key.meta) {
				const sequence = typeof key.sequence === "string" ? key.sequence : "";
				// biome-ignore lint/suspicious/noControlCharactersInRegex: Ignore control key sequences.
				if (sequence && !/^[\x00-\x1f\x7f]+$/.test(sequence)) {
					currentAsk.value += sequence;
					overlayFooter.content = currentAsk.value;
				} else if (name === "space") {
					currentAsk.value += " ";
					overlayFooter.content = currentAsk.value;
				}
			}
			return;
		}
		if (paletteOpen) {
			key.preventDefault?.();
			key.stopPropagation?.();
			if (name === "escape") {
				paletteOpen = false;
				overlay.visible = false;
				editor.focus();
			} else if (name === "up") {
				paletteIndex = (paletteIndex + commands.length - 1) % commands.length;
				showPalette();
			} else if (name === "down") {
				paletteIndex = (paletteIndex + 1) % commands.length;
				showPalette();
			} else if (name === "return") {
				paletteOpen = false;
				overlay.visible = false;
				editor.focus();
				commands[paletteIndex]?.run();
			}
			return;
		}
		if (
			(name === "tab" || name === "right") &&
			!key.ctrl &&
			!key.alt &&
			!key.meta &&
			!key.shift
		) {
			const matches = slashMatches();
			if (matches.length === 1 && matches[0] !== editor.plainText) {
				key.preventDefault?.();
				key.stopPropagation?.();
				editor.setText(matches[0] ?? "");
				editor.gotoBufferEnd();
				return;
			}
			if (name === "tab" && matches.length) {
				key.preventDefault?.();
				return;
			}
		}
		if (
			(name === "up" || name === "down") &&
			prompts.length &&
			(!editor.plainText || editor.plainText === prompts[recall])
		) {
			key.preventDefault?.();
			recall = Math.min(
				prompts.length,
				Math.max(0, recall + (name === "up" ? -1 : 1)),
			);
			editor.setText(prompts[recall] ?? "");
			editor.gotoBufferEnd();
			return;
		}
		if (name === "pageup" || name === "pagedown") {
			history.scrollBy(name === "pageup" ? -8 : 8);
			return;
		}
		if (key.ctrl && name === "p") {
			paletteOpen = true;
			paletteIndex = 0;
			editor.blur();
			showPalette();
			return;
		}
		if (key.alt && name === "a") {
			inspector.visible = !inspector.visible;
			statusText.content = inspector.visible
				? "Agents and diff panel shown"
				: "Agents and diff panel hidden";
			return;
		}
		if (key.ctrl && name === "m") {
			cycleModel();
			return;
		}
		if (name === "escape") {
			actions.cancel();
			return;
		}
		if (key.ctrl && name === "c") actions.cancel();
		if (key.ctrl && name === "d") actions.exit();
	};
	renderer.keyInput?.on("keypress", onKey);

	return {
		reset(previous = []) {
			for (const entry of transcript.splice(0)) {
				history.remove(entry);
				entry.destroy();
			}
			prompts.splice(0, prompts.length, ...previous);
			recall = prompts.length;
			streaming = undefined;
			diffText.content = "No diff available";
		},
		log(text: string) {
			streaming = undefined;
			appendMarkdown(text);
		},
		delta(text: string) {
			if (!streaming) streaming = appendMarkdown("");
			const combined = streaming.content + clean(text);
			if (combined.length > streamLimit)
				capNotice(`stream truncated to ${streamLimit} chars`);
			streaming.content = combined.slice(0, streamLimit);
		},
		status(text: string) {
			lastStatus = safeText(text, 500);
			statusText.content = lastStatus;
			conversationHeader.content = `  CONVERSATION  ·  ${safeText(text, 100)}`;
		},
		agents(lines: string[]) {
			for (const node of agentNodes) agentBox.remove(node);
			const content = lines.map((line) => safeText(line, 300)).filter(Boolean);
			agentNodes = content
				.slice(0, 30)
				.map((line) => label(renderer, line, colors.text));
			if (!agentNodes.length) agentNodes = [noAgents];
			for (const node of agentNodes) agentBox.add(node);
		},
		diff(text: string) {
			const body = safeText(text, 20000);
			diffText.content = body ? diffAware(body) : "No diff available";
		},
		metrics(model: string, tokens: number, cost: number, session: string) {
			const safeModel = safeText(model, 80);
			const safeSession = safeText(session, 12);
			if (safeModel) {
				modelLabel.content = `◈ ${safeModel}`;
				const modelIndex = actions.models.findIndex((item) => item === model);
				if (modelIndex >= 0) selectedModel = modelIndex;
			}
			const tokenCount = Number.isFinite(tokens)
				? Math.max(0, Math.floor(tokens)).toLocaleString()
				: "—";
			sessionText.content = `${safeSession || "Session"}\n${tokenCount} tokens\n${model.startsWith("chatgpt/") ? "ChatGPT plan" : formatCost(cost)}`;
		},
		ask(
			question: string,
			confirm: boolean,
			extra?: readonly string[],
		): Promise<string> {
			if (currentAsk) finishAsk(currentAsk.confirm ? "no" : "cancelled");
			paletteOpen = false;
			editor.blur();
			const safeQuestion = safeText(question, question.length);
			const always = confirm && extra?.includes("always") === true;
			clearOverlayContent();
			overlayTitle.content = confirm ? "APPROVAL REQUIRED" : "QUESTION";
			const questionText = label(renderer, safeQuestion, colors.text);
			if (isDiffLike(safeQuestion))
				questionText.content = colorizeDiff(safeQuestion);
			overlayNodes = [overlayTitle, questionText, overlayFooter];
			overlayContent.add(overlayTitle);
			overlayContent.add(questionText);
			overlayFooter.content = confirm
				? always
					? "Y approve  ·  A always allow  ·  N deny  ·  Esc dismiss"
					: "Y approve  ·  N deny  ·  Esc dismiss"
				: "";
			overlayContent.add(overlayFooter);
			overlay.visible = true;
			return new Promise((resolve) => {
				currentAsk = {
					confirm,
					always,
					resolve,
					question: safeQuestion,
					value: "",
				};
			});
		},
		close() {
			if (closed) return;
			closed = true;
			renderer.keyInput?.off("keypress", onKey);
			renderer.off?.("resize", onResize);
			if (currentAsk) {
				const ask = currentAsk;
				currentAsk = undefined;
				ask.resolve(ask.confirm ? "no" : "cancelled");
			}
			if (ownsRenderer) renderer.destroy();
		},
	};
}
