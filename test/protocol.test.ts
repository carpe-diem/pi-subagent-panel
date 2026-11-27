import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	appendJsonl,
	argSummary,
	JsonlTail,
	parseInboxMessage,
	parseTraceEvent,
	resultSummary,
	sanitize,
	stoppedByPerson,
	undeliveredMessages,
} from "../src/protocol.js";

const ESC = String.fromCharCode(27);
const dir = () => mkdtempSync(join(tmpdir(), "subagent-panel-"));

describe("sanitize", () => {
	it("strips escape sequences and control characters, keeps newlines and tabs", () => {
		expect(sanitize(`a${ESC}[31mred${ESC}[0m b${ESC}]0;title${String.fromCharCode(7)}c\td\ne${String.fromCharCode(0)}`)).toBe("ared bc\td\ne");
	});
});

describe("argSummary", () => {
	it("shows what a call reads, searches or runs", () => {
		expect(argSummary("read", { path: "src/a.ts", offset: 10, limit: 5 })).toBe("src/a.ts:10-14");
		expect(argSummary("grep", { pattern: "foo", path: "src" })).toBe('"foo" src');
		expect(argSummary("bash", { command: "npm  test\n" })).toBe("npm test");
	});
	it("writes paths under the working folder relative to it", () => {
		expect(argSummary("read", { path: `${process.cwd()}/src/a.ts` })).toBe("src/a.ts");
	});
});

describe("resultSummary", () => {
	it("gives the size of a long result and the first line of a failure", () => {
		expect(resultSummary({ content: [{ type: "text", text: "a\nb\nc" }] }, false)).toBe("3 lines");
		expect(resultSummary({ content: [{ type: "text", text: "boom\nstack" }] }, true)).toBe("boom");
	});
});

describe("parsing", () => {
	it("refuses lines it did not write, and sanitizes the rest", () => {
		expect(parseTraceEvent({ t: "tool_start", id: "1", tool: "read", args: `x${ESC}[2J`, at: 1 })).toEqual({ t: "tool_start", id: "1", tool: "read", args: "x", at: 1 });
		expect(parseTraceEvent({ t: "tool_start", id: "1", at: 1 })).toBeUndefined();
		expect(parseTraceEvent({ t: "bogus", at: 1 })).toBeUndefined();
		expect(parseInboxMessage({ kind: "say", text: "  ", at: 1 })).toBeUndefined();
	});
});

describe("JsonlTail", () => {
	it("returns only new lines, and waits for a line still being written", () => {
		const f = join(dir(), "t.jsonl");
		writeFileSync(f, `${JSON.stringify({ t: "turn_end", at: 1 })}\n{"t":"turn_e`);
		const tail = new JsonlTail(f, parseTraceEvent);
		expect(tail.read()).toHaveLength(1);
		appendJsonl(f, { t: "turn_end", at: 2 });
		expect(tail.read()).toHaveLength(0); // the cut line resumed into garbage, the new one is next
	});
});

describe("delivery", () => {
	it("knows which messages the sub-agent never received", () => {
		const d = dir();
		const inbox = join(d, "inbox.jsonl");
		const trace = join(d, "trace.jsonl");
		appendJsonl(inbox, { kind: "say", text: "one", at: 1 });
		appendJsonl(inbox, { kind: "say", text: "two", at: 2 });
		appendJsonl(trace, { t: "person", text: "one", at: 3 });
		expect(undeliveredMessages(inbox, trace)).toEqual(["two"]);
	});
	it("knows when the person stopped it", () => {
		const trace = join(dir(), "trace.jsonl");
		appendJsonl(trace, { t: "settled", aborted: true, at: 1 });
		expect(stoppedByPerson(trace)).toBe(true);
	});
});
