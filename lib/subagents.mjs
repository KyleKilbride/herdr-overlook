/**
 * Headless in-tab subagent discovery, keyed by the Herdr pane of the parent agent:
 * - Claude Code `Task`/`Agent` subagents from `<session>/subagents/*.meta.json`, scoped strictly to the pane's
 *   `agent_session`.
 * - Stock Pi (`pi-subagents`) `mode: "background"` helpers from child session `.jsonl` files (`parentSession` header +
 *   latest `pi-subagents_launch_metadata`), the parent's `subagent_result`/`subagent_ping` entries, and live child
 *   `pi` processes of the parent `pi` process (Pi retitles itself to `pi`, so argv and env are not readable).
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const STALE_TRANSCRIPT_MS = 30 * 60_000;
const FOREGROUND_IDLE_GRACE_MS = 2_000;
/** A background child is spawned right after its launch metadata is written; allow for `etime` rounding and resumes. */
const LAUNCH_MATCH_BEFORE_MS = 3_000;
const LAUNCH_MATCH_AFTER_MS = 30_000;
const HEADER_READ_BYTES = 64 * 1024;
const LAUNCH_METADATA = "pi-subagents_launch_metadata";

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

function oneLine(raw) {
	if (typeof raw !== "string") return undefined;
	const line = raw
		.trim()
		.split(/\r?\n/)
		.find((l) => l.trim())
		?.trim();
	return line ? line.slice(0, 80) : undefined;
}

/** `<session>/subagents` strictly from `agent.agent_session` (no cwd guess, so unrelated Claude runs never bleed in). */
function claudeSubagentDir(agent, claudeDir) {
	const ref = agent.agent_session;
	if (agent.agent !== "claude" || !ref?.value) return undefined;
	if (ref.kind === "path" && ref.value.endsWith(".jsonl")) {
		const candidate = join(dirname(ref.value), basename(ref.value, ".jsonl"), "subagents");
		return existsSync(candidate) ? candidate : undefined;
	}
	if (ref.kind !== "id") return undefined;
	const projectsDir = join(claudeDir, "projects");
	if (agent.cwd) {
		const direct = join(projectsDir, agent.cwd.replace(/[^a-zA-Z0-9-]/g, "-"), ref.value, "subagents");
		if (existsSync(direct)) return direct;
	}
	try {
		for (const proj of readdirSync(projectsDir)) {
			const candidate = join(projectsDir, proj, ref.value, "subagents");
			if (existsSync(candidate)) return candidate;
		}
	} catch {
		// No projects dir.
	}
	return undefined;
}

export function readClaudeSubagents(agent, claudeDir, nowMs = Date.now()) {
	const subDir = claudeSubagentDir(agent, claudeDir);
	if (!subDir) return [];
	let files;
	try {
		files = readdirSync(subDir).filter((f) => f.endsWith(".meta.json"));
	} catch {
		return [];
	}
	const parentSettled = agent.agent_status === "idle" || agent.agent_status === "done";
	const found = [];
	for (const metaFile of files) {
		try {
			const metaPath = join(subDir, metaFile);
			const meta = JSON.parse(readFileSync(metaPath, "utf8"));
			if (meta.finished === true || meta.stoppedByUser === true) continue;
			const metaStat = statSync(metaPath, { throwIfNoEntry: false });
			const jsonlStat = statSync(metaPath.replace(/\.meta\.json$/, ".jsonl"), { throwIfNoEntry: false });
			const lastActivityMs = Math.max(metaStat?.mtimeMs ?? 0, jsonlStat?.mtimeMs ?? 0);
			if (lastActivityMs > 0 && nowMs - lastActivityMs > STALE_TRANSCRIPT_MS) continue;
			// A foreground Task subagent cannot outlive a settled parent turn: drop aborted foreground runs.
			if (meta.requestShape === "foreground" && parentSettled && lastActivityMs > 0 && nowMs - lastActivityMs > FOREGROUND_IDLE_GRACE_MS) {
				continue;
			}
			const id = metaFile.replace(/^agent-/, "").replace(/\.meta\.json$/, "");
			const description = oneLine(meta.description);
			const agentType = typeof meta.agentType === "string" && meta.agentType.trim() ? meta.agentType.trim() : "Task";
			found.push({
				startedMs: metaStat?.birthtimeMs || metaStat?.mtimeMs || 0,
				item: { key: id, ...(description ? { title: description } : { name: id.slice(0, 12) }), agent: agentType },
			});
		} catch {
			// Partial write; next tick.
		}
	}
	return found.sort((a, b) => a.startedMs - b.startedMs).map((entry) => entry.item);
}

// ---------------------------------------------------------------------------
// Stock Pi (pi-subagents) background helpers
// ---------------------------------------------------------------------------

/** `ps` `etime` (`[[dd-]hh:]mm:ss`) in milliseconds. */
export function parseEtime(raw) {
	const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(raw.trim());
	if (!m) return undefined;
	const [, d = "0", h = "0", min, s] = m;
	return (((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(s)) * 1000;
}

/** One `ps` call: every process with its parent, start time and command name. */
export function listProcesses(nowMs = Date.now()) {
	const run = spawnSync("ps", ["-A", "-o", "pid=,ppid=,etime=,comm="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
	if (run.status !== 0) return [];
	const procs = [];
	for (const line of run.stdout.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
		const elapsed = m && parseEtime(m[3]);
		if (elapsed === undefined || !m) continue;
		procs.push({ pid: Number(m[1]), ppid: Number(m[2]), startMs: nowMs - elapsed, comm: m[4].trim() });
	}
	return procs;
}

export function processStartMs(pid, nowMs = Date.now()) {
	const run = spawnSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8" });
	const elapsed = run.status === 0 ? parseEtime(run.stdout) : undefined;
	return elapsed === undefined ? undefined : nowMs - elapsed;
}

const isPiCommand = (raw) => basename(String(raw ?? "").trim()) === "pi";

/** The pane's parent `pi` process among Herdr's `pane.process_info` foreground processes. */
export function piPidFromProcessInfo(info) {
	return info?.foreground_processes?.find((p) => isPiCommand(p.argv0) || isPiCommand(p.name))?.pid;
}

function readFirstLine(path) {
	let fd;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.alloc(HEADER_READ_BYTES);
		const n = readSync(fd, buf, 0, buf.length, 0);
		const nl = buf.subarray(0, n).indexOf(0x0a);
		return nl < 0 ? undefined : buf.subarray(0, nl).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * Tracks Pi background helpers across reconcile ticks. Session files are append-only, so each one is read
 * incrementally from its last complete line; child headers never change and are read once.
 */
export class PiHelperTracker {
	constructor(deps = {}) {
		this.deps = { listProcesses, processStartMs, now: Date.now, ...deps };
		this.headers = new Map(); // child path -> parentSession (or null)
		this.tails = new Map(); // path -> { offset, state }
		this.parents = new Map(); // pane id -> { sessionFile, pid, startMs }
	}

	/** Appends complete new lines of `path` to `state` through `onEntry`; resets if the file was rewritten. */
	scan(path, needle, initState, onEntry) {
		let tail = this.tails.get(path);
		let size;
		try {
			size = statSync(path).size;
		} catch {
			this.tails.delete(path);
			return undefined;
		}
		if (!tail || size < tail.offset) {
			tail = { offset: 0, state: initState() };
			this.tails.set(path, tail);
		}
		if (size === tail.offset) return tail.state;
		let fd;
		try {
			fd = openSync(path, "r");
			const buf = Buffer.alloc(size - tail.offset);
			const n = readSync(fd, buf, 0, buf.length, tail.offset);
			const end = buf.subarray(0, n).lastIndexOf(0x0a);
			if (end < 0) return tail.state;
			for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
				if (!line.includes(needle)) continue;
				try {
					onEntry(tail.state, JSON.parse(line));
				} catch {
					// Not a JSON line.
				}
			}
			tail.offset += end + 1;
		} catch {
			// Unreadable right now; retry next tick.
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
		return tail.state;
	}

	/** Latest launch metadata of a child session. */
	launchOf(childPath) {
		return this.scan(childPath, LAUNCH_METADATA, () => ({}), (state, entry) => {
			if (entry.type !== "custom" || entry.customType !== LAUNCH_METADATA || !entry.data) return;
			const ts = Date.parse(entry.data.timestamp ?? entry.timestamp ?? "");
			if (Number.isNaN(ts)) return;
			state.launch = { ts, mode: entry.data.mode, name: entry.data.name, title: entry.data.title, agent: entry.data.agent };
		})?.launch;
	}

	/** Child session file -> newest `subagent_result`/`subagent_ping` time the parent recorded for it. */
	settledOf(parentPath) {
		return (
			this.scan(parentPath, "subagent_", () => new Map(), (settled, entry) => {
				if (entry.type !== "custom_message" || (entry.customType !== "subagent_result" && entry.customType !== "subagent_ping")) return;
				const file = entry.details?.sessionFile;
				const ts = Date.parse(entry.timestamp ?? "");
				if (typeof file === "string" && !Number.isNaN(ts) && ts > (settled.get(file) ?? 0)) settled.set(file, ts);
			}) ?? new Map()
		);
	}

	/**
	 * Background children of `parentPath` written since `sinceMs` that the parent has not yet recorded as finished.
	 * Headers are read once per file; only matching children written since `sinceMs` are scanned for launch metadata.
	 */
	unfinishedChildren(parentPath, sinceMs) {
		const dir = dirname(parentPath);
		let files;
		try {
			files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
		} catch {
			return [];
		}
		const out = [];
		let settled;
		for (const file of files) {
			const path = join(dir, file);
			if (path === parentPath) continue;
			if (!this.headers.has(path)) {
				const line = readFirstLine(path);
				if (line === undefined) continue; // header not written yet
				let parent = null;
				try {
					const header = JSON.parse(line);
					if (header.type === "session" && typeof header.parentSession === "string") parent = header.parentSession;
				} catch {
					// Not a Pi session.
				}
				this.headers.set(path, parent);
			}
			if (this.headers.get(path) !== parentPath) continue;
			if ((statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) < sinceMs) continue;
			const launch = this.launchOf(path);
			if (!launch || launch.mode !== "background" || launch.ts < sinceMs) continue;
			settled ??= this.settledOf(parentPath);
			if ((settled.get(path) ?? -1) >= launch.ts) continue;
			out.push({ path, ...launch });
		}
		return out.sort((a, b) => a.ts - b.ts);
	}

	/** The parent `pi` pid and start time for a pane, cached while the session and pid stay the same. */
	async parentProcess(agent, processInfo) {
		const sessionFile = agent.agent_session.value;
		const cached = this.parents.get(agent.pane_id);
		if (cached && cached.sessionFile === sessionFile) {
			try {
				process.kill(cached.pid, 0);
				return cached;
			} catch (error) {
				if (error?.code === "EPERM") return cached;
			}
		}
		this.parents.delete(agent.pane_id);
		const pid = piPidFromProcessInfo(await processInfo(agent.pane_id).catch(() => undefined));
		if (!pid) return undefined;
		const startMs = this.deps.processStartMs(pid, this.deps.now());
		if (startMs === undefined) return undefined;
		const entry = { sessionFile, pid, startMs };
		this.parents.set(agent.pane_id, entry);
		return entry;
	}

	/** pane id -> active background helper items. Spawns `ps` only when some Pi pane has an unfinished child. */
	async collect(snapshot, processInfo) {
		const pending = [];
		const livePanes = new Set();
		for (const agent of snapshot.agents) {
			if (agent.agent !== "pi" || agent.agent_session?.kind !== "path" || !agent.agent_session.value) continue;
			livePanes.add(agent.pane_id);
			const parent = await this.parentProcess(agent, processInfo);
			if (!parent) continue;
			// A child launched before this parent process started belongs to an earlier run of the session.
			const children = this.unfinishedChildren(agent.agent_session.value, parent.startMs - LAUNCH_MATCH_BEFORE_MS);
			if (children.length > 0) pending.push({ paneId: agent.pane_id, parent, children });
		}
		for (const paneId of this.parents.keys()) if (!livePanes.has(paneId)) this.parents.delete(paneId);

		const byPane = new Map();
		if (pending.length === 0) return byPane;
		const procs = this.deps.listProcesses(this.deps.now());
		for (const { paneId, parent, children } of pending) {
			const kids = procs.filter((p) => p.ppid === parent.pid && isPiCommand(p.comm)).sort((a, b) => a.startMs - b.startMs);
			const claimed = new Set();
			const items = [];
			for (const child of children) {
				const kid = kids.find(
					(k) => !claimed.has(k.pid) && k.startMs >= child.ts - LAUNCH_MATCH_BEFORE_MS && k.startMs <= child.ts + LAUNCH_MATCH_AFTER_MS,
				);
				if (!kid) continue;
				claimed.add(kid.pid);
				items.push({ key: child.path, name: child.name || child.title || basename(child.path, ".jsonl"), agent: child.agent });
			}
			if (items.length > 0) byPane.set(paneId, items);
		}
		return byPane;
	}
}

/** pane id -> active headless subagents (Pi background helpers, then Claude subagents). */
export async function collectActiveSubagents(snapshot, { claudeDir, piTracker, processInfo, nowMs = Date.now() }) {
	const byPane = await piTracker.collect(snapshot, processInfo);
	for (const agent of snapshot.agents) {
		if (agent.agent !== "claude") continue;
		const items = readClaudeSubagents(agent, claudeDir, nowMs);
		if (items.length > 0) byPane.set(agent.pane_id, [...(byPane.get(agent.pane_id) ?? []), ...items]);
	}
	return byPane;
}
