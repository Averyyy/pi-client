import { Container, Text } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";

describe("chat viewport", () => {
	test("defaults the transcript scrollbar to auto and accepts overrides", () => {
		const automatic = createChatViewport({
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
		});
		const hidden = createChatViewport({
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
			scrollbar: "hidden",
		});

		expect(automatic.transcript.scrollbar).toBe("auto");
		expect(hidden.transcript.scrollbar).toBe("hidden");
	});

	test("forwards onTranscriptScroll to the transcript ScrollView", () => {
		const onTranscriptScroll = vi.fn();
		const viewport = createChatViewport({
			document: new Text("line 1\nline 2", 0, 0),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
			onTranscriptScroll,
		});

		viewport.transcript.scrollToStart();

		expect(onTranscriptScroll).toHaveBeenCalledWith(0);
	});
});
