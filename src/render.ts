/**
 * How a `delegate` call's result is drawn. Collapsed: the first lines and a count of the rest.
 * Expanded (ctrl+o): the steps the sub-agent took, from its trace, then the whole answer. The steps
 * are drawn for the person only; the result the model gets is the text, unchanged.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { readTrace, type TraceEvent } from "./protocol.js";

const COLLAPSED_LINES = 8;

interface ResultLike {
	content?: Array<{ type: string; text?: string }>;
	details?: unknown;
}

export function stepLines(events: readonly TraceEvent[], width: number, theme: Theme): string[] {
	const ends = new Map<string, Extract<TraceEvent, { t: "tool_end" }>>();
	for (const e of events) if (e.t === "tool_end") ends.set(e.id, e);
	const out: string[] = [];
	for (const e of events) {
		if (e.t === "tool_start") {
			const end = ends.get(e.id);
			const tail = end ? (end.ok ? theme.fg("muted", `  ↳ ${end.summary}`) : theme.fg("error", `  ✗ ${end.summary}`)) : theme.fg("warning", "  …");
			out.push(truncateToWidth(`${theme.fg("toolTitle", e.tool)} ${theme.fg("text", e.args)}${tail}`, width));
		} else if (e.t === "person") out.push(truncateToWidth(theme.fg("accent", `you → ${e.text}`), width));
	}
	return out;
}

export function renderResult(result: ResultLike, options: { expanded: boolean; isPartial: boolean }, theme: Theme) {
	return {
		invalidate(): void {},
		render(width: number): string[] {
			const w = Math.max(10, width);
			const text = (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
			const body: string[] = [];
			for (const para of text.split("\n")) {
				if (!para.trim()) body.push("");
				else for (const l of wrapTextWithAnsi(para, w)) body.push(theme.fg("toolOutput", l));
			}
			if (options.isPartial) return body.slice(-COLLAPSED_LINES);
			const trace = (result.details as { trace?: unknown } | undefined)?.trace;
			const events = typeof trace === "string" ? readTrace(trace) : [];
			const steps = events.filter((e) => e.t === "tool_start").length;
			if (!options.expanded) {
				const shown = body.slice(0, COLLAPSED_LINES);
				const bits = [body.length > shown.length ? `${body.length - shown.length} more lines` : "", steps ? `${steps} step${steps === 1 ? "" : "s"}` : ""].filter(Boolean);
				if (bits.length) shown.push(theme.fg("dim", `… ${bits.join(" · ")} (ctrl+o to expand)`));
				return shown;
			}
			return steps ? [theme.fg("muted", theme.bold("steps")), ...stepLines(events, w, theme), "", ...body] : body;
		},
	};
}
