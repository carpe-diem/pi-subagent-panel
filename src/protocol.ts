/**
 * The contract between the pieces of this package, and between it and any host that runs sub-agents.
 *
 * Files, one pair per run, in a folder the host picks:
 *   - `trace.jsonl`: the sub-agent appends what it does (each call it starts and ends, the text it
 *     writes, each message the person sent it, and when it settles). The panel reads it.
 *   - `inbox.jsonl`: the panel appends the person's messages (and stop requests). The sub-agent reads
 *     it and delivers each one to itself as a steering message.
 * The sub-agent learns where they are from two environment variables, `TRACE_ENV` and `INBOX_ENV`.
 *
 * Events on `pi.events`, emitted by whatever starts sub-agents (this package's launcher, or a host):
 *   - `subagent:started` with `RunStarted`
 *   - `subagent:ended`   with `RunEnded`
 * and emitted by the panel, for the host to act on:
 *   - `subagent:continue` with `ContinueRequest`: the person wrote to a run that has finished. A host
 *     that supports it starts a new run that continues the conversation, and emits `subagent:started`
 *     with `continues` set.
 *
 * Both files sit in a folder the sub-agent's own model may be able to write in, so every line is
 * checked field by field and every string is stripped of control characters before it reaches the
 * terminal. Nothing read from a trace should be passed to a model: the steps are for the person.
 */
import { appendFileSync, closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export const TRACE_ENV = "PI_SUBAGENT_TRACE";
export const INBOX_ENV = "PI_SUBAGENT_INBOX";
export const TRACE_FILE = "trace.jsonl";
export const INBOX_FILE = "inbox.jsonl";

export const EVENT_STARTED = "subagent:started";
export const EVENT_ENDED = "subagent:ended";
export const EVENT_CONTINUE = "subagent:continue";

export interface RunStarted {
	/** Unique id of the run. */
	id: string;
	/** What the person knows the agent as, e.g. "scout". */
	name: string;
	/** The model it runs on, for display. */
	model?: string;
	/** The brief it was given. */
	task: string;
	/** Absolute paths of the run's trace and inbox. */
	trace: string;
	inbox: string;
	/** The run this one continues, when the person wrote to a finished run. */
	continues?: string;
}

export interface RunEnded {
	id: string;
	/** "succeeded", "failed", "killed", "timed-out", or the host's own word. */
	state: string;
}

export interface ContinueRequest {
	/** The finished run to continue. */
	id: string;
	/** What the person wrote. */
	text: string;
}

/** The longest string one trace field keeps. A step is a glance; the session file has the rest. */
export const FIELD_CHARS = 400;

export type TraceEvent =
	| { t: "tool_start"; id: string; tool: string; args: string; at: number }
	| { t: "tool_end"; id: string; tool: string; ok: boolean; summary: string; ms?: number; at: number }
	| { t: "text"; text: string; at: number }
	| { t: "turn_end"; at: number }
	| { t: "person"; text: string; at: number }
	| { t: "settled"; aborted: boolean; at: number };

export type InboxMessage = { kind: "say"; text: string; at: number } | { kind: "abort"; at: number };

const ESC = String.fromCharCode(27);
const CSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const OSC = new RegExp(`${ESC}\\][^${String.fromCharCode(7)}${ESC}]*(${String.fromCharCode(7)}|${ESC}\\\\)?`, "g");
const CONTROL = new RegExp(
	`[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
	"g",
);

/**
 * Remove what a terminal would act on: escape sequences and every other control character except
 * newline and tab. A sub-agent that prints `ESC ] …` must not retitle or repaint the terminal.
 */
export function sanitize(text: string): string {
	return text.replace(CSI, "").replace(OSC, "").replace(CONTROL, "");
}

export function clip(text: string, max = FIELD_CHARS): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Paths under the working folder, written from it: the folder is the same on every line. */
function relative(text: string, cwd = process.cwd()): string {
	if (!cwd || cwd === "/") return text;
	return text.split(`${cwd}/`).join("").split(cwd).join(".");
}

/** The part of a call's arguments a person needs to follow along: what it reads, searches or runs. */
export function argSummary(tool: string, args: unknown): string {
	const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
	const path = str(a.path) ?? str(a.file_path) ?? str(a.file);
	let out: string;
	switch (tool) {
		case "read": {
			const off = typeof a.offset === "number" ? a.offset : undefined;
			const lim = typeof a.limit === "number" ? a.limit : undefined;
			out = `${path ?? "?"}${off !== undefined ? `:${off}${lim !== undefined ? `-${off + lim - 1}` : ""}` : ""}`;
			break;
		}
		case "grep":
		case "find": {
			const pat = str(a.pattern) ?? str(a.query) ?? str(a.glob) ?? "";
			out = [pat ? JSON.stringify(pat) : "", path ?? str(a.glob) ?? ""].filter(Boolean).join(" ");
			break;
		}
		case "ls":
			out = path ?? ".";
			break;
		case "bash":
			out = str(a.command) ?? "";
			break;
		case "edit":
		case "write":
			out = path ?? "";
			break;
		default:
			out = Object.entries(a)
				.filter(([, v]) => typeof v === "string" || typeof v === "number")
				.slice(0, 3)
				.map(([k, v]) => `${k}=${clip(String(v), 60)}`)
				.join(" ");
	}
	return clip(relative(sanitize(out).replace(/\s+/g, " ")), 160);
}

/** One line on what a call gave back: its size, or its first line when it failed. */
export function resultSummary(result: unknown, isError: boolean): string {
	const content = (result as { content?: unknown } | null | undefined)?.content;
	const text = Array.isArray(content)
		? content
				.map((c) =>
					c && typeof c === "object" && (c as { type?: unknown }).type === "text"
						? String((c as { text?: unknown }).text ?? "")
						: "",
				)
				.join("\n")
		: typeof result === "string"
			? result
			: "";
	const clean = sanitize(text).trim();
	if (isError) return clip(clean.split("\n")[0] || "failed", 160);
	if (!clean) return "no output";
	const lines = clean.split("\n").length;
	return lines === 1 ? clip(clean, 80) : `${lines} lines`;
}

/** Append one JSON line. A failure is swallowed: a panel that misses a step is no reason to fail a call. */
export function appendJsonl(path: string, value: unknown): void {
	try {
		appendFileSync(path, `${JSON.stringify(value)}\n`);
	} catch {
		/* the panel shows less */
	}
}

const READ_CHUNK = 256 * 1024;

/**
 * Reads a JSONL file as it grows: each `read()` returns the lines added since the last one. A line
 * cut off by a write in progress waits for the next read. A plain file only, opened without following
 * a link or blocking on a pipe.
 */
export class JsonlTail<T> {
	private offset = 0;
	private partial = "";
	constructor(
		readonly path: string,
		private readonly parse: (raw: unknown) => T | undefined,
	) {}

	read(): T[] {
		let chunk = "";
		try {
			const fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const st = fstatSync(fd);
				if (!st.isFile()) return [];
				if (st.size < this.offset) {
					this.offset = 0;
					this.partial = "";
				}
				const want = Math.min(READ_CHUNK, st.size - this.offset);
				if (want <= 0) return [];
				const buf = Buffer.alloc(want);
				const n = readSync(fd, buf, 0, want, this.offset);
				this.offset += n;
				chunk = buf.subarray(0, n).toString("utf8");
			} finally {
				closeSync(fd);
			}
		} catch {
			return [];
		}
		const lines = (this.partial + chunk).split("\n");
		this.partial = lines.pop() ?? "";
		const out: T[] = [];
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const v = this.parse(JSON.parse(line));
				if (v !== undefined) out.push(v);
			} catch {
				/* not a line we wrote */
			}
		}
		return out;
	}

	/** Everything still unread, however long. */
	readAll(): T[] {
		const out: T[] = [];
		for (let i = 0; i < 64; i++) {
			const batch = this.read();
			if (batch.length === 0) break;
			out.push(...batch);
		}
		return out;
	}
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const s = (v: unknown, max = FIELD_CHARS): string | undefined =>
	typeof v === "string" ? clip(sanitize(v), max) : undefined;

/** Checked field by field, with every string sanitized. */
export function parseTraceEvent(raw: unknown): TraceEvent | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	if (!num(r.at)) return undefined;
	const at = r.at;
	switch (r.t) {
		case "tool_start": {
			const id = s(r.id, 128);
			const tool = s(r.tool, 128);
			return id && tool ? { t: "tool_start", id, tool, args: s(r.args) ?? "", at } : undefined;
		}
		case "tool_end": {
			const id = s(r.id, 128);
			const tool = s(r.tool, 128);
			if (!id || !tool || typeof r.ok !== "boolean") return undefined;
			return { t: "tool_end", id, tool, ok: r.ok, summary: s(r.summary) ?? "", ...(num(r.ms) ? { ms: r.ms } : {}), at };
		}
		case "text":
			return typeof r.text === "string" ? { t: "text", text: clip(sanitize(r.text), 4000), at } : undefined;
		case "turn_end":
			return { t: "turn_end", at };
		case "person": {
			const text = s(r.text, 2000);
			return text === undefined ? undefined : { t: "person", text, at };
		}
		case "settled":
			return typeof r.aborted === "boolean" ? { t: "settled", aborted: r.aborted, at } : undefined;
		default:
			return undefined;
	}
}

export function parseInboxMessage(raw: unknown): InboxMessage | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	if (!num(r.at)) return undefined;
	if (r.kind === "abort") return { kind: "abort", at: r.at };
	if (r.kind === "say" && typeof r.text === "string" && r.text.trim()) return { kind: "say", text: clip(r.text, 4000), at: r.at };
	return undefined;
}

export function readTrace(path: string): TraceEvent[] {
	return new JsonlTail(path, parseTraceEvent).readAll();
}

/** What the person said to the run that it received, in order. */
export function personMessages(tracePath: string): string[] {
	return readTrace(tracePath)
		.filter((e): e is Extract<TraceEvent, { t: "person" }> => e.t === "person")
		.map((e) => e.text);
}

/**
 * What the person wrote to the run that it never received: the sub-agent delivers its inbox in order
 * and records each one it delivered, so the undelivered ones are the inbox's tail past that count.
 */
export function undeliveredMessages(inboxPath: string, tracePath: string): string[] {
	const says = new JsonlTail(inboxPath, parseInboxMessage)
		.readAll()
		.filter((m): m is Extract<InboxMessage, { kind: "say" }> => m.kind === "say")
		.map((m) => m.text);
	return says.slice(personMessages(tracePath).length);
}

/** Ask a running sub-agent to deliver `text` to itself. */
export function sendToInbox(inboxPath: string, text: string): void {
	appendJsonl(inboxPath, { kind: "say", text, at: Date.now() });
}

/** Ask a running sub-agent to stop what it is doing, as Escape would in a session. */
export function abortViaInbox(inboxPath: string): void {
	appendJsonl(inboxPath, { kind: "abort", at: Date.now() });
}

/** True when the sub-agent stopped because the person asked it to. */
export function stoppedByPerson(tracePath: string): boolean {
	return readTrace(tracePath).some((e) => e.t === "settled" && e.aborted);
}
