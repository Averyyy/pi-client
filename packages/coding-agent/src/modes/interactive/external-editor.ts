import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TUI, TuiMainScreen } from "@earendil-works/pi-tui";
import { stripBom } from "../../utils/text.ts";

export interface ExternalEditorOptions {
	command: string;
	content: string;
}

export type ExternalEditorResult = { status: "complete"; content: string } | { status: "failed"; message: string };

/** Leave the transcript in terminal scrollback while the external editor owns the terminal. */
export function stopForExternalEditor(tui: TUI): void {
	if (tui.mode === "regular") {
		tui.stop();
		return;
	}

	// Without a viewport height the fullscreen layout gives the transcript just one row.
	// Render the same children directly, clearing the previous dump on repeated launches.
	tui.stop({ preserveScreen: true });
	const transcript = new TuiMainScreen(tui.terminal, tui.getShowHardwareCursor());
	for (const child of tui.children) transcript.addChild(child);
	transcript.renderNow(true);
	transcript.stop();
}

export async function editInExternalEditor(options: ExternalEditorOptions): Promise<ExternalEditorResult> {
	let directory: string | undefined;
	try {
		directory = mkdtempSync(join(tmpdir(), "pi-editor-"));
		const filePath = join(directory, "prompt.md");
		writeFileSync(filePath, options.content, "utf-8");
		process.stdout.write(`Launching external editor: ${options.command}\nPi will resume when the editor exits.\n`);

		// Do not use spawnSync here. On Windows, synchronous child_process calls can keep
		// Node/libuv's console input read active after the parent pauses stdin, racing
		// vim/nvim for the console input buffer until Ctrl+C cancels the pending read.
		const exit = await new Promise<number | NodeJS.Signals | null>((resolve) => {
			const [editor, ...editorArgs] = options.command.split(" ");
			const child =
				process.platform === "win32"
					? spawn(`${options.command} "${filePath.replaceAll('"', '""')}"`, {
							stdio: "inherit",
							shell: true,
						})
					: spawn(editor, [...editorArgs, filePath], { stdio: "inherit" });
			child.on("error", () => resolve(null));
			child.on("close", (code, signal) => resolve(code ?? signal));
		});

		if (exit === null) {
			return { status: "failed", message: `Failed to launch external editor: ${options.command}` };
		}
		if (exit !== 0) {
			return {
				status: "failed",
				message: `External editor exited with ${typeof exit === "number" ? `code ${exit}` : exit}; prompt unchanged`,
			};
		}

		return { status: "complete", content: stripBom(readFileSync(filePath, "utf-8")).replace(/\n$/, "") };
	} catch (error) {
		// Callers start the editor from key handlers, where a thrown error would crash pi. A full or
		// unwritable temp dir lands here.
		return {
			status: "failed",
			message: `External editor failed: ${error instanceof Error ? error.message : String(error)}; prompt unchanged`,
		};
	} finally {
		try {
			if (directory) rmSync(directory, { recursive: true, force: true });
		} catch {
			// Cleanup is best effort.
		}
	}
}
