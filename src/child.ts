/**
 * The sub-agent's half. Active only when the process was started with `TRACE_ENV` / `INBOX_ENV`
 * set, which whatever launched it does; in any other pi process it does nothing.
 *
 *  - `reportTrace` appends each call, its result, the text the agent writes and when it settles to
 *    the run's trace, for the panel.
 *  - `followInbox` reads the person's messages from the inbox and delivers each to this agent as a
 *    steering message, or aborts the run when asked.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendJsonl, argSummary, type InboxMessage, JsonlTail, parseInboxMessage, resultSummary } from "./protocol.js";

/** How often buffered text is written, so a streamed answer is not one write per token. */
const TEXT_FLUSH_MS = 150;
/** How often the inbox is checked. */
const INBOX_POLL_MS = 300;

type Nested = { parentToolCallId?: string };

export function reportTrace(pi: Pick<ExtensionAPI, "on">, path: string | undefined): void {
	if (!path) return;
	let buffered = "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const flush = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
		if (!buffered) return;
		appendJsonl(path, { t: "text", text: buffered, at: Date.now() });
		buffered = "";
	};
	pi.on("message_update", (event) => {
		const e = (event as { assistantMessageEvent?: { type?: string; delta?: unknown } }).assistantMessageEvent;
		if (e?.type !== "text_delta" || typeof e.delta !== "string") return;
		buffered += e.delta;
		if (!timer) {
			timer = setTimeout(flush, TEXT_FLUSH_MS);
			timer.unref?.();
		}
	});
	pi.on("message_end", () => flush());
	pi.on("tool_execution_start", (event) => {
		if ((event as Nested).parentToolCallId) return;
		flush();
		appendJsonl(path, { t: "tool_start", id: event.toolCallId, tool: event.toolName, args: argSummary(event.toolName, event.args), at: Date.now() });
	});
	pi.on("tool_execution_end", (event) => {
		if ((event as Nested).parentToolCallId) return;
		appendJsonl(path, {
			t: "tool_end",
			id: event.toolCallId,
			tool: event.toolName,
			ok: !event.isError,
			summary: resultSummary(event.result, event.isError),
			...(typeof (event as { durationMs?: number }).durationMs === "number"
				? { ms: Math.round((event as { durationMs: number }).durationMs) }
				: {}),
			at: Date.now(),
		});
	});
	pi.on("turn_end", () => {
		flush();
		appendJsonl(path, { t: "turn_end", at: Date.now() });
	});
	pi.on("agent_settled", (event) => {
		flush();
		appendJsonl(path, { t: "settled", aborted: event.aborted, at: Date.now() });
	});
}

/**
 * Deliver the person's messages while the agent works, as `steer`: pi hands each over once the calls
 * in flight end, before the next model call. Before the agent starts and after it settles the inbox
 * is left unread: a print-mode sub-agent exits once it settles, so a message then would be lost; the
 * panel sees it undelivered and asks the launcher to continue the conversation instead.
 */
export function followInbox(
	pi: Pick<ExtensionAPI, "on" | "sendUserMessage">,
	inboxPath: string | undefined,
	tracePath: string | undefined,
): void {
	if (!inboxPath) return;
	const inbox = new JsonlTail<InboxMessage>(inboxPath, parseInboxMessage);
	let ctx: ExtensionContext | undefined;
	let busy = false;
	pi.on("agent_start", (_e, c) => {
		busy = true;
		ctx = c;
	});
	pi.on("tool_execution_start", (_e, c) => {
		ctx = c;
	});
	pi.on("agent_settled", () => {
		busy = false;
	});
	const poll = setInterval(() => {
		if (!busy) return;
		for (const msg of inbox.read()) {
			if (msg.kind === "abort") {
				try {
					ctx?.abort();
				} catch {
					/* nothing running */
				}
				continue;
			}
			try {
				pi.sendUserMessage(msg.text, { deliverAs: "steer" });
				if (tracePath) appendJsonl(tracePath, { t: "person", text: msg.text, at: Date.now() });
			} catch (err) {
				if (tracePath)
					appendJsonl(tracePath, {
						t: "text",
						text: `\n[could not deliver your message: ${err instanceof Error ? err.message : String(err)}]\n`,
						at: Date.now(),
					});
			}
		}
	}, INBOX_POLL_MS);
	poll.unref?.();
	pi.on("session_shutdown", () => clearInterval(poll));
}
