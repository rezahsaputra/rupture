import { describe, expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { startUI } from "../src/ui";

describe("Rupture terminal UI", () => {
	test("renders the workspace and adapts to terminal resize", async () => {
		const setup = await createTestRenderer({ width: 92, height: 28 });
		const ui = await startUI(
			{
				submit: () => {},
				cancel: () => {},
				exit: () => {},
				models: ["Claude 3.7"],
				workspace: "C:/work/rupture",
			},
			setup.renderer,
		);
		try {
			await setup.renderOnce();
			expect(setup.captureCharFrame()).toContain("RUPTURE");
			expect(setup.captureCharFrame()).toContain("Claude 3.7");
			expect(setup.captureCharFrame()).toContain("C:/work/rupture");
			expect(setup.captureCharFrame()).not.toContain("Build and iterate");
			expect(setup.captureCharFrame()).not.toContain("$0.00");

			setup.resize(54, 16);
			await setup.renderOnce();
			const frame = setup.captureCharFrame();
			expect(frame).toContain("RUPTURE");
			expect(frame.trimEnd().split("\n").length).toBeLessThanOrEqual(16);
		} finally {
			ui.close();
			setup.renderer.destroy();
		}
	});

	test("Enter submits editor text and Shift+Enter inserts a newline", async () => {
		const setup = await createTestRenderer({ width: 84, height: 24 });
		const submitted: string[] = [];
		const ui = await startUI(
			{
				submit: (text) => submitted.push(text),
				cancel: () => {},
				exit: () => {},
				models: [],
			},
			setup.renderer,
		);
		try {
			await setup.mockInput.typeText("first line");
			setup.renderer.keyInput.emit("keypress", {
				name: "return",
				shift: true,
				ctrl: false,
				alt: false,
				meta: false,
				preventDefault() {},
				stopPropagation() {},
			} as any);
			await setup.mockInput.typeText("second line");
			setup.mockInput.pressEnter();
			await setup.renderOnce();
			expect(submitted).toEqual(["first line\nsecond line"]);
		} finally {
			ui.close();
			setup.renderer.destroy();
		}
	});

	test("confirmation requires an explicit yes key", async () => {
		const setup = await createTestRenderer({ width: 80, height: 24 });
		const ui = await startUI(
			{ submit: () => {}, cancel: () => {}, exit: () => {}, models: [] },
			setup.renderer,
		);
		try {
			const denied = ui.ask("Run the requested command?", true);
			await setup.renderOnce();
			expect(setup.captureCharFrame()).toContain("APPROVAL REQUIRED");
			expect(setup.captureCharFrame()).toContain("Run the requested command?");
			setup.mockInput.pressKey("n");
			expect(await denied).toBe("no");
			const answer = ui.ask("Run the requested command?", true);
			await setup.renderOnce();
			setup.mockInput.pressKey("y");
			expect(await answer).toBe("yes");
		} finally {
			ui.close();
			setup.renderer.destroy();
		}
	});

	test("command palette selects and submits a model change", async () => {
		const setup = await createTestRenderer({ width: 90, height: 26 });
		const submitted: string[] = [];
		const ui = await startUI(
			{
				submit: (text) => submitted.push(text),
				cancel: () => {},
				exit: () => {},
				models: ["Aster", "Birch"],
			},
			setup.renderer,
		);
		try {
			setup.mockInput.pressKey("p", { ctrl: true });
			await setup.renderOnce();
			expect(setup.captureCharFrame()).toContain("COMMAND PALETTE");
			setup.mockInput.pressArrow("down");
			setup.mockInput.pressEnter();
			await setup.renderOnce();
			expect(submitted).toEqual(["/model Birch"]);
			expect(setup.captureCharFrame()).toContain("◈ Birch");
		} finally {
			ui.close();
			setup.renderer.destroy();
		}
	});

	test("question input preserves case and spaces and supports backspace", async () => {
		const setup = await createTestRenderer({ width: 80, height: 24 });
		const ui = await startUI(
			{ submit: () => {}, cancel: () => {}, exit: () => {}, models: [] },
			setup.renderer,
		);
		try {
			const answer = ui.ask("What should I name it?", false);
			await setup.renderOnce();
			await setup.mockInput.typeText("A bX");
			setup.mockInput.pressBackspace();
			setup.mockInput.pressEnter();
			expect(await answer).toBe("A b");
		} finally {
			ui.close();
			setup.renderer.destroy();
		}
	});

	test("diff text is displayed literally and metrics use supplied values", async () => {
		const setup = await createTestRenderer({ width: 120, height: 30 });
		const ui = await startUI(
			{ submit: () => {}, cancel: () => {}, exit: () => {}, models: ["Aster"] },
			setup.renderer,
		);
		try {
			ui.diff("+ * Keep this literal\n- NameCase");
			ui.metrics?.("Aster", 1234, 0.25, "session-42");
			await setup.renderOnce();
			const frame = setup.captureCharFrame();
			expect(frame).toContain("+ * Keep");
			expect(frame).toContain("NameCase");
			expect(frame).toContain("1,234");
			expect(frame).toContain("$0.2500");
			expect(frame).toContain("session-42");
		} finally {
			ui.close();
			setup.renderer.destroy();
		}
	});
});
test("over-cap input submits truncated text with a visible notice", async () => {
	const r = await createTestRenderer({ width: 110, height: 30 });
	const submitted: string[] = [];
	const ui = await startUI(
		{ submit: (s) => submitted.push(s), cancel() {}, exit() {}, models: [] },
		r.renderer,
	);
	try {
		await r.mockInput.pasteBracketedText("a".repeat(120005));
		r.mockInput.pressEnter();
		await r.renderOnce();
		expect(submitted).toHaveLength(1);
		expect(submitted[0]).toBe("a".repeat(120000));
		expect(r.captureCharFrame()).toContain("input truncated to 120000 chars");
		ui.log("b".repeat(12345));
		await r.renderOnce();
		expect(r.captureCharFrame()).toContain(
			"log entry truncated to 12000 chars",
		);
	} finally {
		ui.close();
		r.renderer.destroy();
	}
});

test("slash autocomplete hints matches and Tab completes a unique command", async () => {
	const r = await createTestRenderer({ width: 110, height: 30 });
	const submitted: string[] = [];
	const ui = await startUI(
		{ submit: (s) => submitted.push(s), cancel() {}, exit() {}, models: [] },
		r.renderer,
	);
	try {
		await r.mockInput.typeText("/se");
		await r.renderOnce();
		const hint = r.captureCharFrame();
		expect(hint).toContain("/sessions");
		expect(hint).toContain("/settings");
		for (let i = 0; i < 3; i++) r.mockInput.pressBackspace();
		await r.mockInput.typeText("/compa");
		r.mockInput.pressTab();
		await r.renderOnce();
		expect(r.captureCharFrame()).toContain("/compact");
		r.mockInput.pressEnter();
		expect(submitted).toEqual(["/compact"]);
	} finally {
		ui.close();
		r.renderer.destroy();
	}
});

test("approval with extra ['always'] offers A and resolves 'always'", async () => {
	const r = await createTestRenderer({ width: 100, height: 28 });
	const ui = await startUI(
		{ submit: () => {}, cancel() {}, exit() {}, models: [] },
		r.renderer,
	);
	try {
		const answer = ui.ask("Run the requested command?", true, ["always"]);
		await r.renderOnce();
		expect(r.captureCharFrame()).toContain("A always");
		r.mockInput.pressKey("a");
		expect(await answer).toBe("always");
	} finally {
		ui.close();
		r.renderer.destroy();
	}
});

test("approval without extra ignores A and still approves with Y", async () => {
	const r = await createTestRenderer({ width: 100, height: 28 });
	const ui = await startUI(
		{ submit: () => {}, cancel() {}, exit() {}, models: [] },
		r.renderer,
	);
	try {
		const answer = ui.ask("Run the requested command?", true);
		await r.renderOnce();
		expect(r.captureCharFrame()).not.toContain("A always");
		r.mockInput.pressKey("a");
		await r.renderOnce();
		expect(r.captureCharFrame()).toContain("APPROVAL REQUIRED");
		r.mockInput.pressKey("y");
		expect(await answer).toBe("yes");
	} finally {
		ui.close();
		r.renderer.destroy();
	}
});

test("diff-shaped bodies render colored add/remove lines with ANSI stripped", async () => {
	const r = await createTestRenderer({ width: 140, height: 40 });
	const ui = await startUI(
		{ submit: () => {}, cancel() {}, exit() {}, models: [] },
		r.renderer,
	);
	const spanFor = (needle: string) => {
		const span = r
			.captureSpans()
			.lines.flatMap((line) => line.spans)
			.find((item) => item.text.includes(needle));
		if (!span) throw new Error(`no span containing ${needle}`);
		return span;
	};
	try {
		const answer = ui.ask(
			"diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n-removed line\n+added \u001b[31mline\n context",
			true,
		);
		await r.renderOnce();
		const frame = r.captureCharFrame();
		expect(frame).toContain("+added line");
		expect(frame).toContain("-removed line");
		expect(frame).not.toContain("31m");
		const added = spanFor("+added");
		const removed = spanFor("-removed");
		expect(added.fg.g).toBeGreaterThan(added.fg.r);
		expect(removed.fg.r).toBeGreaterThan(removed.fg.g);
		expect(added.fg.equals(removed.fg)).toBe(false);
		r.mockInput.pressKey("n");
		expect(await answer).toBe("no");
		ui.diff("--- a/y.ts\n+++ b/y.ts\n@@ -1 +1 @@\n-oldrow\n+newrow");
		await r.renderOnce();
		const panelAdded = spanFor("+newrow");
		expect(panelAdded.fg.g).toBeGreaterThan(panelAdded.fg.r);
		expect(spanFor("-oldrow").fg.equals(panelAdded.fg)).toBe(false);
	} finally {
		ui.close();
		r.renderer.destroy();
	}
});

test("prompt recall and clearing on session change", async () => {
	const r = await createTestRenderer({ width: 110, height: 30 });
	const submitted: string[] = [];
	const ui = await startUI(
		{
			submit: (s) => submitted.push(s),
			cancel() {},
			exit() {},
			models: ["mock/local"],
		},
		r.renderer,
	);
	try {
		ui.log("Previous session content");
		await r.mockInput.typeText("recall this");
		r.mockInput.pressEnter();
		r.mockInput.pressArrow("up");
		r.mockInput.pressEnter();
		expect(submitted).toEqual(["recall this", "recall this"]);
		ui.reset?.();
		await r.renderOnce();
		expect(r.captureCharFrame()).not.toContain("Previous session content");
	} finally {
		ui.close();
		r.renderer.destroy();
	}
});
