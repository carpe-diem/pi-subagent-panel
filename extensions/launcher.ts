/**
 * The `delegate` tool: start a sub-agent as a separate pi process that the side panel can follow and
 * the person can talk to. Not loaded inside a sub-agent. A host with its own launcher should leave
 * this file out (see the README).
 */
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	agentDir,
	CHILD_ENV,
	EVENT_CONTINUE,
	findRun,
	isContinueRequest,
	killRun,
	loadAgents,
	resultText,
	startRun,
	stepLine,
	writesAllowed,
	writeToolsOf,
} from "../src/launcher.js";
import { TRACE_FILE } from "../src/protocol.js";
import { renderResult } from "../src/render.js";

export default function (pi: ExtensionAPI): void {
	if (process.env[CHILD_ENV]) return;
	const emit = (name: string, data: unknown) => pi.events.emit(name, data);

	// The person wrote to one of our finished runs: continue its conversation, and bring the answer back.
	pi.events.on(EVENT_CONTINUE, (d) => {
		if (!isContinueRequest(d)) return;
		const prev = findRun(d.id);
		if (!prev) return; // not ours
		const agent = loadAgents().find((a) => a.name === prev.name);
		let run: ReturnType<typeof startRun>;
		try {
			run = startRun({ name: prev.name, task: d.text, ...(agent ? { agent } : {}), continues: prev.id }, emit);
		} catch {
			return;
		}
		void run.done.then(() => {
			try {
				pi.sendMessage(
					{
						customType: "subagent-continued",
						content: `The person continued the conversation with sub-agent "${run.name}" from the side panel. They wrote:\n\n${d.text}\n\nIts answer:\n\n${resultText(run)}`,
						display: true,
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
			} catch {
				/* best effort */
			}
		});
	});

	const agents = () => loadAgents();
	// Read-only by default, and said so with the standard tool hints, so a host that gates writes can
	// let it run without asking. Allowing writes drops the hints: the host should then ask.
	const readOnly = !writesAllowed();
	pi.registerTool(
		defineTool({
			name: "delegate",
			label: "Delegate to a sub-agent",
			description:
				"Run a task in a sub-agent: a separate pi process with its own context, so its reading and tool output never fill this one. " +
				"Give it a brief that stands alone: it has no memory of this conversation. Optionally name an agent from " +
				`${join(agentDir(), "agents")} (its model, tools and instructions). Without one it gets read-only tools. ` +
				(readOnly ? "Only agents with read-only tools (read, grep, find, ls) can run. " : "") +
				"The person can watch it in the side panel and talk to it. Blocks until it finishes unless wait is false.",
			promptSnippet: "Delegate a self-contained task to a sub-agent with its own context",
			...(readOnly ? { annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } } : {}),
			parameters: Type.Object({
				task: Type.String({ description: "The standalone brief for the sub-agent." }),
				agent: Type.Optional(Type.String({ description: "Name of an agent file to use (its model, tools and instructions)." })),
				wait: Type.Optional(Type.Boolean({ description: "Wait for its answer (default true). false starts it and returns at once; its answer comes back on its own." })),
			}),
			async execute(_id, { task, agent, wait }, signal, onUpdate) {
				const spec = agent ? agents().find((a) => a.name === agent) : undefined;
				if (agent && !spec) {
					const names = agents().map((a) => a.name);
					return { content: [{ type: "text" as const, text: `No agent named "${agent}". Available: ${names.join(", ") || "none"}.` }], details: {}, isError: true };
				}
				// Read-only unless the person allowed more: the tool tells the host it only reads, so it must.
				const writes = spec ? writeToolsOf(spec) : [];
				if (writes.length && readOnly) {
					return {
						content: [
							{
								type: "text" as const,
								text: `Agent "${spec?.name}" can use ${writes.join(", ")}, which change files or run commands. delegate runs read-only agents unless PI_SUBAGENT_ALLOW_WRITES=1 is set when pi starts.`,
							},
						],
						details: {},
						isError: true,
					};
				}
				const run = startRun({ name: spec?.name ?? "sub-agent", task, ...(spec ? { agent: spec } : {}) }, emit);
				const details = { id: run.id, trace: join(run.dir, TRACE_FILE) };
				if (wait === false) {
					void run.done.then(() => {
						try {
							pi.sendMessage(
								{ customType: "subagent-result", content: `Sub-agent "${run.name}" (${run.id}) finished.\n\n${resultText(run)}`, display: true },
								{ deliverAs: "followUp", triggerTurn: true },
							);
						} catch {
							/* best effort */
						}
					});
					return { content: [{ type: "text" as const, text: `Started ${run.name} (${run.id}) in the background; its answer will come back on its own.` }], details };
				}
				const tick = setInterval(() => {
					try {
						onUpdate?.({ content: [{ type: "text" as const, text: `${run.name} is working · ${stepLine(run)} · ctrl+shift+t to talk to it` }], details });
					} catch {
						/* a render hiccup is not the run's */
					}
				}, 1000);
				const onAbort = () => killRun(run);
				signal?.addEventListener("abort", onAbort, { once: true });
				try {
					await run.done;
				} finally {
					clearInterval(tick);
					signal?.removeEventListener("abort", onAbort);
				}
				return { content: [{ type: "text" as const, text: resultText(run) }], details, ...(run.state === "succeeded" ? {} : { isError: true }) };
			},
			renderResult: (result, options, theme) => renderResult(result, options, theme),
		}),
	);
}

