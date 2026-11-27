/** Inside a sub-agent started with the protocol's environment: report its steps, take the person's messages. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { followInbox, reportTrace } from "../src/child.js";
import { INBOX_ENV, TRACE_ENV } from "../src/protocol.js";

export default function (pi: ExtensionAPI): void {
	// Loaded twice when the launcher passes it with -e and the package is also installed: once is enough.
	const g = globalThis as Record<string, unknown>;
	if (g["pi-subagent-panel.child"]) return;
	g["pi-subagent-panel.child"] = true;
	reportTrace(pi, process.env[TRACE_ENV]);
	followInbox(pi, process.env[INBOX_ENV], process.env[TRACE_ENV]);
}
