/**
 * The side panel: a pi overlay anchored to the right of the terminal that follows each sub-agent the
 * session started (every call it makes, what came back, the text it writes).
 *
 * It opens without the keyboard, so the person keeps typing in the session. ctrl+shift+t (or ctrl+q)
 * hands the keyboard to the panel, where they can write to the agent (delivered as a steer while it
 * works, or as a continued conversation once it has finished), stop it with Escape, switch tabs with
 * ←/→ and scroll with ↑/↓. On a terminal narrower than PANEL_MIN_COLUMNS it opens full screen when
 * asked for.
 *
 * It learns about runs from `subagent:started` / `subagent:ended` on pi.events, reads each run's
 * trace, writes the person's messages to its inbox, and asks for a continuation with
 * `subagent:continue`. It never passes anything it reads to a model.
 */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	abortViaInbox,
	type ContinueRequest,
	EVENT_CONTINUE,
	JsonlTail,
	parseTraceEvent,
	type RunEnded,
	type RunStarted,
	sanitize,
	sendToInbox,
	type TraceEvent,
	undeliveredMessages,
} from "./protocol.js";
import { safeComponent } from "./safe.js";

/** The keys that hand the keyboard to the panel and back. ctrl+t is pi's reserved thinking toggle. */
export const PANEL_KEYS = ["ctrl+shift+t", "ctrl+q"] as const;
/** Below this many columns the panel does not fit beside the chat: it opens full screen when focused. */
export const PANEL_MIN_COLUMNS = 110;
const POLL_MS = 250;
/** Rows left for pi's editor and footer under the panel. */
const BOTTOM_RESERVE = 6;
/** How long the panel stays on screen after every run in it finished, when nobody is looking. */
const LINGER_MS = 20_000;
const MAX_THREADS = 8;
const STATUS_KEY = "subagent-panel";
/** How long to wait for a host to start a continuation before saying it can't. */
const CONTINUE_TIMEOUT_MS = 10_000;

export interface PanelRun {
	id: string;
	name: string;
	model: string;
	task: string;
	inbox: string;
	trace: string;
	continued: boolean;
	startedAt: number;
	endedAt?: number;
	state: string;
	tail: JsonlTail<TraceEvent>;
	events: TraceEvent[];
	/** Messages the person typed that the trace has not yet shown as delivered. */
	pending: string[];
}

export interface PanelThread {
	key: string;
	name: string;
	runs: PanelRun[];
	seenAt: number;
	/** A continuation was asked for and not started yet: since when, and what the person wrote. */
	awaitingContinueSince?: number;
	awaitingText?: string;
}

type Emit = (name: string, data: unknown) => void;

interface PanelState {
	threads: PanelThread[];
	active: number;
	input: string;
	scroll: number;
	hidden: boolean;
	idle: boolean;
	/** The person asked for the panel: makes it visible so pi can focus it (pi focuses visible overlays only). */
	wanted: boolean;
	notice?: string;
	emit?: Emit;
	ctx?: ExtensionContext;
	mode?: "side" | "full";
	gen?: number;
	handle?: { focus(): void; unfocus(): void; isFocused(): boolean; setHidden(h: boolean): void };
	tui?: { requestRender(force?: boolean): void; terminal: { rows: number; columns: number } };
	close?: () => void;
	timer?: ReturnType<typeof setInterval>;
}

const KEY = "pi-subagent-panel.state";
function state(): PanelState {
	const g = globalThis as Record<string, unknown>;
	g[KEY] ??= { threads: [], active: 0, input: "", scroll: 0, hidden: false, idle: false, wanted: false } satisfies PanelState;
	return g[KEY] as PanelState;
}

/** The panel only exists in the terminal UI. */
export function panelAvailable(ctx: ExtensionContext | undefined): boolean {
	return !!ctx && ctx.hasUI && (ctx as { mode?: string }).mode !== "rpc";
}

export function setEmitter(emit: Emit): void {
	state().emit = emit;
}

export function rememberContext(ctx: ExtensionContext): void {
	state().ctx = ctx;
}

// ── runs ────────────────────────────────────────────────────────────────────────────────────────

function newRun(d: RunStarted): PanelRun {
	return {
		id: d.id,
		name: d.name,
		model: d.model ?? "",
		task: d.task,
		inbox: d.inbox,
		trace: d.trace,
		continued: !!d.continues,
		startedAt: Date.now(),
		state: "running",
		tail: new JsonlTail(d.trace, parseTraceEvent),
		events: [],
		pending: [],
	};
}

/** A run started (`subagent:started`): follow it, opening the panel if there is a UI to open it in. */
export function onStarted(d: RunStarted): void {
	const st = state();
	if (!d || typeof d.id !== "string" || typeof d.trace !== "string" || typeof d.inbox !== "string") return;
	// The same run announced twice (two launchers, or a bridge and a host that both emit): follow it once.
	if (st.threads.some((t) => t.runs.some((r) => r.id === d.id))) return;
	const run = newRun({ ...d, name: sanitize(String(d.name ?? "agent")), task: sanitize(String(d.task ?? "")) });
	const thread = d.continues ? st.threads.find((t) => t.runs.some((r) => r.id === d.continues)) : undefined;
	if (thread) {
		thread.runs.push(run);
		thread.awaitingContinueSince = undefined;
		thread.awaitingText = undefined;
		st.active = st.threads.indexOf(thread);
	} else {
		st.threads.push({ key: d.id, name: run.name, runs: [run], seenAt: Date.now() });
		if (!st.handle?.isFocused()) st.active = st.threads.length - 1;
	}
	while (st.threads.length > MAX_THREADS) {
		const i = st.threads.findIndex((t) => !!t.runs.at(-1)?.endedAt);
		if (i < 0) break;
		st.threads.splice(i, 1);
		if (st.active > i) st.active -= 1;
	}
	st.scroll = 0;
	st.hidden = false;
	st.idle = false;
	if (st.ctx && panelAvailable(st.ctx)) ensureOpen(st.ctx);
}

/** A run ended (`subagent:ended`). */
export function onEnded(d: RunEnded): void {
	const st = state();
	for (const thread of st.threads) {
		const run = thread.runs.find((r) => r.id === d?.id);
		if (!run || run.endedAt) continue;
		run.events.push(...run.tail.readAll());
		run.state = typeof d.state === "string" ? sanitize(d.state) : "ended";
		run.endedAt = Date.now();
		carryOver(thread, run);
		st.tui?.requestRender();
	}
}

/** The person wrote to a run that settled before it read the message: continue with what it never got. */
function carryOver(thread: PanelThread, run: PanelRun): void {
	if (thread.runs.at(-1) !== run || run.state !== "succeeded") return;
	const left = undeliveredMessages(run.inbox, run.trace);
	run.pending = [];
	if (left.length) askToContinue(thread, run, left.join("\n\n"));
}

function askToContinue(thread: PanelThread, last: PanelRun, text: string): void {
	const st = state();
	if (!st.emit) return;
	thread.awaitingContinueSince = Date.now();
	thread.awaitingText = text;
	last.pending = [];
	st.notice = undefined;
	st.emit(EVENT_CONTINUE, { id: last.id, text } satisfies ContinueRequest);
}

export function panelThreads(): readonly PanelThread[] {
	return state().threads;
}

// ── showing it ──────────────────────────────────────────────────────────────────────────────────

export function focusPanel(ctx: ExtensionContext): void {
	const st = state();
	if (st.threads.length === 0) {
		ctx.ui.notify("No sub-agents in this session yet.", "info");
		return;
	}
	st.hidden = false;
	st.idle = false;
	st.wanted = true;
	ensureOpen(ctx);
	st.handle?.setHidden(false);
	st.handle?.focus();
	st.tui?.requestRender();
}

export function toggleHidden(): boolean {
	const st = state();
	st.hidden = !st.hidden;
	if (st.hidden) release();
	st.handle?.setHidden(st.hidden);
	st.tui?.requestRender();
	return st.hidden;
}

export function disposePanel(): void {
	const st = state();
	if (st.timer) clearInterval(st.timer);
	st.timer = undefined;
	try {
		st.close?.();
	} catch {
		/* already closed */
	}
	st.close = undefined;
	st.handle = undefined;
	st.tui = undefined;
}

function modeFor(columns: number): "side" | "full" {
	return columns >= PANEL_MIN_COLUMNS ? "side" : "full";
}

/** pi reads an overlay's options once, when it opens, so the panel is reopened when its shape must change. */
function ensureOpen(ctx: ExtensionContext): void {
	const st = state();
	st.ctx = ctx;
	const columns = st.tui?.terminal.columns ?? 120;
	if (st.close && st.mode === modeFor(columns)) {
		st.handle?.setHidden(st.hidden);
		if (st.wanted) st.handle?.focus();
		st.tui?.requestRender();
		return;
	}
	if (st.close) {
		const close = st.close;
		st.close = undefined;
		st.handle = undefined;
		close();
	}
	const gen = (st.gen ?? 0) + 1;
	st.gen = gen;
	st.mode = modeFor(columns);
	void ctx.ui
		.custom<void>(
			(tui, theme, _keys, done) => {
				st.tui = tui as unknown as PanelState["tui"];
				st.close = () => done(undefined);
				return safeComponent("sub-agent panel", new PanelComponent(theme));
			},
			{
				overlay: true,
				overlayOptions: () => overlayOptions(st),
				onHandle: (h) => {
					if (st.gen !== gen) return;
					st.handle = h;
					h.setHidden(st.hidden);
					if (st.wanted) h.focus();
					st.tui?.requestRender();
				},
			},
		)
		.finally(() => {
			if (st.gen !== gen) return;
			st.close = undefined;
			st.handle = undefined;
		});
	if (!st.timer) {
		st.timer = setInterval(poll, POLL_MS);
		st.timer.unref?.();
	}
}

function overlayOptions(st: PanelState) {
	const full = st.mode === "full";
	return {
		anchor: "top-right" as const,
		width: full ? ("100%" as const) : ("46%" as const),
		nonCapturing: true,
		visible: (w: number) => {
			const focused = !!st.handle?.isFocused() || st.wanted;
			if (st.hidden || st.threads.length === 0 || (st.idle && !focused)) return false;
			return modeFor(w) === "side" ? st.mode === "side" : focused;
		},
	};
}

function poll(): void {
	const st = state();
	let changed = false;
	const now = Date.now();
	for (const thread of st.threads) {
		for (const run of thread.runs) {
			if (run.endedAt && run.pending.length === 0) continue;
			const fresh = run.tail.read();
			if (!fresh.length) continue;
			run.events.push(...fresh);
			for (const e of fresh) {
				if (e.t !== "person") continue;
				const i = run.pending.indexOf(e.text);
				if (i >= 0) run.pending.splice(i, 1);
			}
			changed = true;
		}
		if (thread.awaitingContinueSince && now - thread.awaitingContinueSince > CONTINUE_TIMEOUT_MS) {
			thread.awaitingContinueSince = undefined;
			thread.awaitingText = undefined;
			st.notice = `Nothing continued ${thread.name}: whatever started it can't continue a finished run.`;
			changed = true;
		}
	}
	const focused = !!st.handle?.isFocused();
	const current = st.threads[st.active];
	if (current && focused) current.seenAt = now;
	const idle =
		!focused &&
		st.threads.every((t) => {
			const last = t.runs.at(-1);
			return !!last?.endedAt && !t.awaitingContinueSince && now - Math.max(last.endedAt, t.seenAt) >= LINGER_MS;
		});
	if (idle !== st.idle) {
		st.idle = idle;
		changed = true;
	}
	updateStatus(st);
	const cols = st.tui?.terminal.columns;
	if (cols && st.ctx && st.close && st.mode !== modeFor(cols)) ensureOpen(st.ctx);
	if (changed) st.tui?.requestRender();
}

function updateStatus(st: PanelState): void {
	const running = st.threads.filter((t) => !t.runs.at(-1)?.endedAt).map((t) => t.name);
	const who = running.length === 1 ? running[0] : `${running.length} agents`;
	const verb = st.handle?.isFocused() ? "go back" : "watch";
	try {
		st.ctx?.ui.setStatus(STATUS_KEY, running.length === 0 ? undefined : `▸ ${who} running · ctrl+shift+t to ${verb}`);
	} catch {
		/* no status line here */
	}
}

// ── input ───────────────────────────────────────────────────────────────────────────────────────

function release(): void {
	const st = state();
	st.wanted = false;
	st.handle?.unfocus();
}

function submit(): void {
	const st = state();
	const text = st.input.trim();
	const thread = st.threads[st.active];
	if (!text || !thread) return;
	st.input = "";
	st.scroll = 0;
	const last = thread.runs.at(-1);
	if (!last) return;
	if (!last.endedAt) {
		sendToInbox(last.inbox, text);
		last.pending.push(text);
		st.notice = undefined;
	} else if (last.state === "succeeded") {
		askToContinue(thread, last, text);
	} else {
		st.notice = `${thread.name} ended as ${last.state}; it can't be continued.`;
	}
}

function stopActive(): void {
	const st = state();
	const last = st.threads[st.active]?.runs.at(-1);
	if (last && !last.endedAt) {
		abortViaInbox(last.inbox);
		st.notice = `Asked ${last.name} to stop.`;
	} else release();
}

// ── drawing ─────────────────────────────────────────────────────────────────────────────────────

const ICON: Record<string, string> = { running: "●", succeeded: "✓", failed: "✗", killed: "✗", "timed-out": "✗", exited: "✓" };

function elapsed(run: PanelRun): string {
	const s = Math.round(((run.endedAt ?? Date.now()) - run.startedAt) / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

const PATH_TOOLS = new Set(["read", "ls", "edit", "write"]);

/** Cut a path from the left, so the file's name stays in view. */
function fitArgs(tool: string, args: string, room: number): string {
	if (room < 4 || visibleWidth(args) <= room) return truncateToWidth(args, Math.max(1, room));
	if (!PATH_TOOLS.has(tool)) return truncateToWidth(args, room);
	let tail = "";
	for (const ch of [...args].reverse()) {
		if (visibleWidth(ch + tail) > room - 1) break;
		tail = ch + tail;
	}
	return `…${tail}`;
}

function stopped(run: PanelRun): boolean {
	return run.events.some((e) => e.t === "settled" && e.aborted);
}

/** The lines of one thread's body, oldest first, each themed and at most `width` wide. */
export function threadBody(thread: PanelThread, width: number, theme: Theme): string[] {
	const out: string[] = [];
	const push = (line: string) => out.push(truncateToWidth(line, width));
	const wrap = (text: string, color: (s: string) => string, indent = "") => {
		const room = Math.max(4, width - indent.length);
		for (const para of text.split("\n")) {
			if (!para.trim()) out.push("");
			else for (const l of wrapTextWithAnsi(para, room)) push(color(indent + l));
		}
	};
	for (const run of thread.runs) {
		if (run.continued) {
			push(theme.fg("accent", theme.bold(`you → ${run.name}`)));
			wrap(run.task, (s) => theme.fg("text", s), "  ");
		} else {
			push(theme.fg("muted", "task"));
			wrap(run.task, (s) => theme.fg("muted", s), "  ");
		}
		out.push("");
		let text = "";
		const flush = () => {
			if (text.trim()) wrap(text.trim(), (s) => theme.fg("text", s));
			text = "";
		};
		const ends = new Map<string, Extract<TraceEvent, { t: "tool_end" }>>();
		for (const e of run.events) if (e.t === "tool_end") ends.set(e.id, e);
		for (const e of run.events) {
			if (e.t === "text") {
				text += e.text;
			} else if (e.t === "tool_start") {
				flush();
				push(`${theme.fg("toolTitle", e.tool)} ${theme.fg("text", fitArgs(e.tool, e.args, width - visibleWidth(e.tool) - 1))}`);
				const end = ends.get(e.id);
				if (end) {
					const ms = end.ms !== undefined ? theme.fg("dim", `  ${end.ms < 1000 ? `${end.ms}ms` : `${(end.ms / 1000).toFixed(1)}s`}`) : "";
					push((end.ok ? theme.fg("muted", `  ↳ ${end.summary}`) : theme.fg("error", `  ✗ ${end.summary}`)) + ms);
				} else push(theme.fg("warning", "  ⠋ running…"));
			} else if (e.t === "person") {
				flush();
				out.push("");
				push(theme.fg("accent", theme.bold(`you → ${run.name}`)));
				wrap(e.text, (s) => theme.fg("text", s), "  ");
				out.push("");
			} else if (e.t === "settled") {
				flush();
			}
		}
		flush();
		for (const p of run.pending) {
			out.push("");
			push(theme.fg("accent", `you → ${run.name}`) + theme.fg("dim", "  (waiting for its next step)"));
			wrap(p, (s) => theme.fg("text", s), "  ");
		}
		if (!run.endedAt) push(theme.fg("warning", `⠿ working… ${elapsed(run)}`));
		else if (stopped(run)) push(theme.fg("warning", `■ you stopped it after ${elapsed(run)}`));
		else if (run.state === "succeeded") push(theme.fg("success", `✓ done in ${elapsed(run)}`));
		else push(theme.fg("error", `✗ ${run.state} after ${elapsed(run)}`));
		out.push("");
	}
	if (thread.awaitingText) {
		push(theme.fg("accent", theme.bold(`you → ${thread.name}`)) + theme.fg("dim", "  (continuing…)"));
		wrap(thread.awaitingText, (s) => theme.fg("text", s), "  ");
	}
	return out;
}

class PanelComponent {
	focused = false;
	constructor(private readonly theme: Theme) {}

	invalidate(): void {}

	handleInput(data: string): void {
		const st = state();
		const n = st.threads.length;
		if (PANEL_KEYS.some((k) => matchesKey(data, k))) release();
		else if (matchesKey(data, "escape")) stopActive();
		else if (matchesKey(data, "enter")) submit();
		else if (matchesKey(data, "backspace")) st.input = st.input.slice(0, -1);
		else if ((matchesKey(data, "left") || matchesKey(data, "shift+tab")) && n > 0 && !st.input) {
			st.active = (st.active - 1 + n) % n;
			st.scroll = 0;
		} else if ((matchesKey(data, "right") || matchesKey(data, "tab")) && n > 0 && !st.input) {
			st.active = (st.active + 1) % n;
			st.scroll = 0;
		} else if (matchesKey(data, "pageUp") || matchesKey(data, "up")) st.scroll += matchesKey(data, "up") ? 1 : 10;
		else if (matchesKey(data, "pageDown") || matchesKey(data, "down"))
			st.scroll = Math.max(0, st.scroll - (matchesKey(data, "down") ? 1 : 10));
		else {
			const text = sanitize(data);
			if (text) st.input += text.replace(/\n/g, " ");
		}
		st.tui?.requestRender();
	}

	render(width: number): string[] {
		const st = state();
		const t = this.theme;
		const rows = Math.max(10, (st.tui?.terminal.rows ?? 30) - BOTTOM_RESERVE);
		const inner = Math.max(10, width - 3);
		const focused = !!st.handle?.isFocused();
		const thread = st.threads[st.active];

		const seen = new Map<string, number>();
		const total = new Map<string, number>();
		for (const th of st.threads) total.set(th.name, (total.get(th.name) ?? 0) + 1);
		const tabs = st.threads
			.map((th, i) => {
				const last = th.runs.at(-1);
				const isStopped = !!last && stopped(last);
				const icon = isStopped ? "■" : (ICON[last?.state ?? "running"] ?? "●");
				const color = last?.state === "running" ? "warning" : last?.state === "succeeded" ? "success" : isStopped ? "warning" : "error";
				const n = (seen.get(th.name) ?? 0) + 1;
				seen.set(th.name, n);
				const name = (total.get(th.name) ?? 1) > 1 ? `${th.name} ${n}` : th.name;
				const label = ` ${t.fg(color, icon)} ${name} `;
				return i === st.active ? t.bg("selectedBg", t.bold(label)) : t.fg("muted", label);
			})
			.join(" ");
		const last = thread?.runs.at(-1);
		const meta = last ? t.fg("dim", `  ${last.model.split("/").at(-1) ?? ""}${last.model ? " · " : ""}${elapsed(last)}`) : "";
		const head = [truncateToWidth(tabs + meta, inner), t.fg("border", "─".repeat(inner))];

		const foot: string[] = [t.fg("border", "─".repeat(inner))];
		if (focused) {
			const prompt = `› ${st.input}`;
			const shown = visibleWidth(prompt) >= inner ? `…${prompt.slice(-(inner - 2))}` : prompt;
			foot.push(t.fg("accent", shown) + t.inverse(" "));
			if (st.notice) foot.push(truncateToWidth(t.fg("warning", st.notice), inner));
			foot.push(truncateToWidth(t.fg("dim", "enter send · esc stop agent · ←/→ tabs · ↑/↓ scroll · ctrl+shift+t back"), inner));
		} else {
			foot.push(truncateToWidth(t.fg("dim", "ctrl+shift+t talk to the agent · /agents hide"), inner));
		}

		const room = Math.max(1, rows - head.length - foot.length);
		const body = thread ? threadBody(thread, inner, t) : [t.fg("muted", "No sub-agents yet.")];
		st.scroll = Math.min(st.scroll, Math.max(0, body.length - room));
		const end = body.length - st.scroll;
		const visible = body.slice(Math.max(0, end - room), end);
		while (visible.length < room) visible.push("");
		if (st.scroll > 0) visible[visible.length - 1] = t.fg("dim", `↓ ${st.scroll} more lines below · ↓ to follow`);

		// One background for the whole panel; a nested background (the active tab) ends with a reset,
		// so the panel's is put back after each one.
		const bgEmpty = t.bg("customMessageBg", "");
		const reset = `${String.fromCharCode(27)}[49m`;
		const bgOpen = bgEmpty.endsWith(reset) ? bgEmpty.slice(0, -reset.length) : bgEmpty;
		const bar = t.fg(focused ? "borderAccent" : "border", "│");
		return [...head, ...visible, ...foot].map((line) => {
			const body = `${bar} ${truncateToWidth(line, inner, "…", true)} `;
			return `${bgOpen}${body.replaceAll(reset, `${reset}${bgOpen}`)}${reset}`;
		});
	}
}
