/** The side panel, following every run announced on pi.events. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	disposePanel,
	focusPanel,
	onEnded,
	onStarted,
	PANEL_KEYS,
	panelAvailable,
	panelThreads,
	rememberContext,
	setEmitter,
	toggleHidden,
} from "../src/panel.js";
import { EVENT_ENDED, EVENT_STARTED, INBOX_ENV, type RunEnded, type RunStarted } from "../src/protocol.js";

export default function (pi: ExtensionAPI): void {
	// A sub-agent has no one watching its terminal.
	if (process.env[INBOX_ENV]) return;
	setEmitter((name, data) => pi.events.emit(name, data));
	pi.events.on(EVENT_STARTED, (d) => onStarted(d as RunStarted));
	pi.events.on(EVENT_ENDED, (d) => onEnded(d as RunEnded));
	const remember = (_e: unknown, ctx: ExtensionContext) => {
		if (panelAvailable(ctx)) rememberContext(ctx);
	};
	pi.on("session_start", remember);
	pi.on("before_agent_start", remember);
	pi.on("tool_execution_start", remember);
	pi.on("session_shutdown", () => disposePanel());
	for (const key of PANEL_KEYS) {
		pi.registerShortcut(key, {
			description: "Talk to the sub-agent in the side panel",
			handler: (ctx) => {
				if (panelAvailable(ctx)) focusPanel(ctx);
			},
		});
	}
	pi.registerCommand("agents", {
		description: "Show this session's sub-agents in the side panel (/agents hide to hide it)",
		handler: async (args, ctx) => {
			if (!panelAvailable(ctx)) return ctx.ui.notify("The sub-agent panel needs the terminal UI.", "info");
			if (args.trim() === "hide") return void toggleHidden();
			if (panelThreads().length === 0) return ctx.ui.notify("No sub-agents in this session yet.", "info");
			focusPanel(ctx);
		},
	});
}
