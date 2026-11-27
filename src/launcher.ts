/**
 * A minimal sub-agent launcher for plain pi: the `delegate` tool.
 *
 * Each run is a separate `pi -p` process with its own context, started with the protocol's
 * environment variables so the panel can follow it and the person can talk to it. It keeps its
 * session, so the person can continue the conversation after it finishes (`subagent:continue`).
 *
 * Agents are Markdown files in `<agent dir>/agents/<name>.md` (the pi agent dir, `~/.pi/agent` by
 * default): frontmatter `description`, `model`, `tools` (comma-separated), `thinking`; the body is
 * appended to the sub-agent's system prompt. Without an agent the sub-agent gets read-only tools.
 *
 * A host that has its own launcher (and emits the protocol's events itself) should not load this
 * file. Inside a sub-agent it registers nothing: sub-agents don't start sub-agents.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ContinueRequest,
	EVENT_CONTINUE,
	EVENT_ENDED,
	EVENT_STARTED,
	INBOX_ENV,
	INBOX_FILE,
	personMessages,
	readTrace,
	type RunEnded,
	type RunStarted,
	stoppedByPerson,
	TRACE_ENV,
	TRACE_FILE,
} from "./protocol.js";

/** Set in every sub-agent this launcher starts. */
export const CHILD_ENV = "PI_SUBAGENT_CHILD";
/** Set to 1 to let `delegate` run agents that can change files or run commands. */
export const ALLOW_WRITES_ENV = "PI_SUBAGENT_ALLOW_WRITES";
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);
const DEFAULT_TOOLS = [...READ_ONLY_TOOLS];

/** Whether `delegate` may run agents with tools beyond the read-only ones. */
export function writesAllowed(): boolean {
	return process.env[ALLOW_WRITES_ENV] === "1";
}

/** The tools of an agent that go beyond reading. */
export function writeToolsOf(agent: Pick<AgentSpec, "tools">): string[] {
	return agent.tools.filter((t) => !READ_ONLY_TOOLS.has(t));
}
const DEFAULT_TIMEOUT_S = 900;

export interface AgentSpec {
	name: string;
	description: string;
	model?: string;
	tools: string[];
	thinking?: string;
	prompt: string;
}

export interface Run {
	id: string;
	name: string;
	model: string;
	task: string;
	dir: string;
	continues?: string;
	child: ChildProcess;
	state: "running" | "succeeded" | "failed" | "killed" | "timed-out";
	done: Promise<void>;
}

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function runsDir(): string {
	return join(agentDir(), "subagent-runs");
}

/** Read `<agent dir>/agents/*.md`. Frontmatter is `key: value` lines; anything else is ignored. */
export function loadAgents(dir = join(agentDir(), "agents")): AgentSpec[] {
	if (!existsSync(dir)) return [];
	const out: AgentSpec[] = [];
	for (const file of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
		const text = readFileSync(join(dir, file), "utf8");
		const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
		const fields: Record<string, string> = {};
		for (const line of (m?.[1] ?? "").split("\n")) {
			const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
			if (kv) fields[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
		}
		out.push({
			name: fields.name || file.replace(/\.md$/, ""),
			description: fields.description ?? "",
			...(fields.model ? { model: fields.model } : {}),
			tools: fields.tools
				? fields.tools
						.replace(/^\[|\]$/g, "")
						.split(",")
						.map((t) => t.trim())
						.filter(Boolean)
				: DEFAULT_TOOLS,
			...(fields.thinking ? { thinking: fields.thinking } : {}),
			prompt: (m?.[2] ?? text).trim(),
		});
	}
	return out;
}

const runs = ((globalThis as Record<string, unknown>)["pi-subagent-panel.runs"] ??= new Map()) as Map<string, Run>;

function newId(name: string): string {
	return `${new Date().toISOString().replace(/[:.]/g, "-")}-${name.replace(/[^A-Za-z0-9_-]/g, "")}-${Math.random().toString(36).slice(2, 8)}`;
}

/** The session file a run wrote, following continuations back to the run that started it. */
export function sessionFileOf(id: string, depth = 0): string | undefined {
	const dir = join(runsDir(), id);
	try {
		const f = readdirSync(join(dir, "session")).find((x) => x.endsWith(".jsonl"));
		if (f) return join(dir, "session", f);
	} catch {
		/* none */
	}
	try {
		const prev = JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).continues as string | undefined;
		return prev && depth < 50 ? sessionFileOf(prev, depth + 1) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * This package's sub-agent half, passed to every sub-agent with -e: a package loaded with -e or from a
 * local folder is not loaded by the processes it starts. The half guards itself against loading twice.
 */
const CHILD_EXTENSION = join(dirname(fileURLToPath(import.meta.url)), "..", "extensions", "child.ts");

/** The pi to start: the one running now, unless PI_SUBAGENT_BIN names another. */
function piCommand(): [string, string[]] {
	const bin = process.env.PI_SUBAGENT_BIN;
	if (bin) return [bin, []];
	return [process.execPath, [process.argv[1] ?? "pi"]];
}

export function startRun(
	opts: { name: string; task: string; agent?: AgentSpec; continues?: string; timeoutSeconds?: number },
	emit: (name: string, data: unknown) => void,
): Run {
	const id = newId(opts.name);
	const dir = join(runsDir(), id);
	mkdirSync(join(dir, "session"), { recursive: true });
	const resume = opts.continues ? sessionFileOf(opts.continues) : undefined;
	if (opts.continues && !resume) throw new Error(`Run ${opts.continues} kept no session, so it can't be continued.`);
	const agent = opts.agent;
	const tools = agent?.tools ?? DEFAULT_TOOLS;
	const [cmd, pre] = piCommand();
	const args = [
		...pre,
		"-p",
		"-e",
		CHILD_EXTENSION,
		...(resume ? ["--session", resume] : ["--session-dir", join(dir, "session")]),
		"--tools",
		tools.join(","),
		...(agent?.model ? ["--model", agent.model] : []),
		...(agent?.thinking ? ["--thinking", agent.thinking] : []),
		...(agent?.prompt ? ["--append-system-prompt", agent.prompt] : []),
		opts.task,
	];
	writeFileSync(join(dir, "run.json"), JSON.stringify({ id, name: opts.name, task: opts.task, continues: opts.continues }, null, 1));
	const out = openSync(join(dir, "answer.txt"), "a");
	const err = openSync(join(dir, "log.txt"), "a");
	const child = spawn(cmd, args, {
		detached: true,
		stdio: ["ignore", out, err],
		env: { ...process.env, [TRACE_ENV]: join(dir, TRACE_FILE), [INBOX_ENV]: join(dir, INBOX_FILE), [CHILD_ENV]: "1" },
	});
	closeSync(out);
	closeSync(err);
	child.unref();
	let resolveDone: () => void = () => {};
	const run: Run = {
		id,
		name: opts.name,
		model: agent?.model ?? "",
		task: opts.task,
		dir,
		...(opts.continues ? { continues: opts.continues } : {}),
		child,
		state: "running",
		done: new Promise<void>((r) => {
			resolveDone = r;
		}),
	};
	runs.set(id, run);
	const timer = setTimeout(() => {
		run.state = "timed-out";
		killRun(run);
	}, (opts.timeoutSeconds ?? DEFAULT_TIMEOUT_S) * 1000);
	timer.unref?.();
	const finish = (code: number | null) => {
		clearTimeout(timer);
		if (run.state === "running") run.state = code === 0 ? "succeeded" : "failed";
		emit(EVENT_ENDED, { id, state: run.state } satisfies RunEnded);
		resolveDone();
	};
	child.on("close", finish);
	child.on("error", () => finish(null));
	emit(EVENT_STARTED, {
		id,
		name: opts.name,
		...(run.model ? { model: run.model } : {}),
		task: opts.task,
		trace: join(dir, TRACE_FILE),
		inbox: join(dir, INBOX_FILE),
		...(opts.continues ? { continues: opts.continues } : {}),
	} satisfies RunStarted);
	return run;
}

export function killRun(run: Run): void {
	if (run.state === "running") run.state = "killed";
	try {
		if (run.child.pid) process.kill(-run.child.pid, "SIGTERM");
	} catch {
		/* gone */
	}
}

export function answerOf(run: Run): string {
	try {
		return readFileSync(join(run.dir, "answer.txt"), "utf8").trim();
	} catch {
		return "";
	}
}

/** The result text for the model: the answer, how it ended, and what the person told it. */
export function resultText(run: Run): string {
	const trace = join(run.dir, TRACE_FILE);
	const said = personMessages(trace);
	const head = stoppedByPerson(trace)
		? `${run.name} was stopped by the person before it finished.`
		: run.state === "succeeded"
			? ""
			: `${run.name} ended as ${run.state}.`;
	const notes = said.length ? `\n\nWhile it ran, the person wrote to it (their own words):\n${said.map((m) => `- ${m}`).join("\n")}` : "";
	return [head, answerOf(run) || "(no answer)"].filter(Boolean).join("\n\n") + notes;
}

/** "4 steps · last: read config.ts", for the waiting tool's own line. Shown to the person only. */
export function stepLine(run: Run): string {
	const starts = readTrace(join(run.dir, TRACE_FILE)).filter((e) => e.t === "tool_start");
	const last = starts.at(-1);
	if (last?.t !== "tool_start") return "starting…";
	return `${starts.length} step${starts.length === 1 ? "" : "s"} · last: ${last.tool} ${last.args.slice(0, 60)}`;
}

export function findRun(id: string): Run | undefined {
	return runs.get(id);
}

export function isContinueRequest(d: unknown): d is ContinueRequest {
	return !!d && typeof (d as ContinueRequest).id === "string" && typeof (d as ContinueRequest).text === "string";
}

export { EVENT_CONTINUE };
